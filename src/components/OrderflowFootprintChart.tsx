import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Anchor,
  BarChart2,
  CalendarRange,
  ChevronDown,
  ChevronLeft,
  Copy,
  Eye,
  EyeOff,
  Magnet,
  Maximize2,
  Minimize2,
  Minus,
  MousePointer2,
  Moon,
  Palette,
  Pause,
  PenTool,
  Play,
  RotateCcw,
  Ruler,
  Scissors,
  Search,
  Settings,
  SkipBack,
  SkipForward,
  Square,
  Sun,
  Trash2,
  TrendingDown,
  TrendingUp,
  Undo2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  VP_DURATION_OPTIONS,
  VP_UNIT_OPTIONS,
  formatVpButterflyTf,
  getButterflyCloudMeta,
  readLocalVpButterflyTfs,
  readSavedButterflyPair,
  sanitizeVpButterflyTfTuple,
  vpTimeframeToMs,
  writeLocalButterflyPair,
  writeLocalVpButterflyTfs,
  type ButterflyCloudId,
  type ButterflyCloudPair,
  type VpButterflyTfTuple,
  type VpButterflyTimeframe,
  type VpButterflyUnit,
} from '../lib/butterflyCloudPrefs';
import { ButterflyCloudInlineSetup, ButterflyCloudSelectorInline } from './ButterflyCloudPicker';
import {
  resolveActiveGexView,
  type BacktestChartMarker,
  type ChartOverlaySeries,
  type ChartPriceLine,
  type ChartTimezone,
  type DataCoverageMetadata,
  type GexExpiryFilter,
  type GexFeedMode,
  type GexKeyLevel,
  type GexLevelStatus,
  type GexStrikeRow,
  type GexVaultSessionDay,
  type GexZoneFrame,
  type OrderflowCandle,
  type OrderflowCandleLevel,
  type OrderflowTimeframe,
  type PremarketStaticBaseline,
  type PublicSnapshot,
} from '../lib/quantMath';
import {
  loadCompressedDepthFrames,
  loadGexZoneFramesFromIdb,
  saveCompressedDepthFrames,
  saveGexZoneFramesToIdb,
} from '../lib/orderflowStorage';
import {
  CANDLE_COLORWAYS,
  DRAWING_COLORS,
  FIB_EXTENSION_LEVELS,
  FIB_LEVELS,
  TPO_LETTERS,
  type AnchoredVpCfg,
  type BubblesIndicatorCfg,
  type CandleColorway,
  type ChartDrawing,
  type ChartPositionZone,
  type ChartStyleCfg,
  type ChartTheme,
  type ColorwaySpec,
  type CompositeVpCfg,
  type DeltaFlipCfg,
  type DepthHistoryFrame,
  type DomDepthCfg,
  type DrawingTemplate,
  type DrawingTool,
  type FixedVpRange,
  type FixedVpSnapshot,
  type FootprintDisplayMode,
  type GexDisplayMode,
  type GexTrailCfg,
  type HvnIndicatorCfg,
  type IndicatorPanelView,
  type OrbCfg,
  type PoorHighLowCfg,
  type ReplaySimPosition,
  type ReplaySimTrade,
  type SelectedChartObject,
  type SessionLevelsCfg,
  type SimpleTpoCfg,
  type VwapIndicatorCfg,
} from './chart/chartTypes';
import {
  etWallTimeToUtcMs,
  formatChartCandleTime,
  formatDateTimeLocalValue,
  formatZoneStamp,
  formatZoneWindow,
  getEtParts,
  getEtSessionBoundsMs,
  getFuturesSessionDayKey,
  getTimezoneSuffix,
  getZoneParts,
  timeframeDurationMs,
} from './chart/chartTimeAndSession';
import {
  computeAbsorptionBubbleRadius,
  computeAnchoredVp,
  computeAutoSwingAvwaps,
  computeCompositeMultiDayVp,
  computeDeltaFlipSignals,
  computeDevelopingVaCurves,
  computeHvnZones,
  computeOrbBoxes,
  computePoorHighLowZones,
  computeRsiSeries,
  computeSessionLevels,
  computeSimpleTpoProfile,
  computeVwapSeries,
  deriveCandleSummary,
  detectCandleAbsorptionBoxes,
  fmtAxisPrice,
  fmtCellQty,
  fmtCompactMoney,
  fmtDuration,
  fmtSummarySigned,
  fmtSummaryUnsigned,
  getUnitDivisor,
  hexToRgba,
  type DisplayClusterRow,
} from './chart/chartIndicators';
import {
  evaluatePineIndicator,
  loadSavedPineIndicators,
  parsePineHeader,
  PINE_V5_TEMPLATES,
  savePineIndicators,
  type SavedPineIndicator,
} from '../lib/pineV5Engine';

export { CANDLE_COLORWAYS };
export type { CandleColorway, ChartDrawing, ChartPositionZone, DepthHistoryFrame, FixedVpRange };

interface CachedCandleRows {
  barFootprintStep: number;
  displayRows: DisplayClusterRow[];
  localMaxTotal: number;
  avgCandleCellVol: number;
  isPureExactCandle: boolean;
}

const CANDLE_ROWS_CACHE = new WeakMap<OrderflowCandle, Map<string, CachedCandleRows>>();

interface CachedCandleSummary {
  v: number;
  c: number;
  h: number;
  l: number;
  lvlLen: number;
  summary: ReturnType<typeof deriveCandleSummary>;
}

const CANDLE_SUMMARY_CACHE = new WeakMap<OrderflowCandle, CachedCandleSummary>();

function findCandleIdxAtOrAfter(candles: OrderflowCandle[], targetTs: number): number {
  let lo = 0;
  let hi = candles.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (candles[mid].t < targetTs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function findCandleIdxExact(candles: OrderflowCandle[], targetTs: number): number {
  const idx = findCandleIdxAtOrAfter(candles, targetTs);
  return idx < candles.length && candles[idx].t === targetTs ? idx : -1;
}

function sliceCandlesByTime(candles: OrderflowCandle[], loT: number, hiT: number): OrderflowCandle[] {
  if (!candles.length || hiT < loT) return [];
  const start = findCandleIdxAtOrAfter(candles, loT);
  if (start >= candles.length) return [];
  let lo = start;
  let hi = candles.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (candles[mid].t <= hiT) lo = mid + 1;
    else hi = mid;
  }
  return lo > start ? candles.slice(start, lo) : [];
}

function lowerBoundGexFrame(frames: GexZoneFrame[], targetTs: number): number {
  let lo = 0;
  let hi = frames.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (frames[mid].t < targetTs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function getGexSourceRank(src: GexZoneFrame['source']): number {
  if (src === 'chain_refresh') return 6;
  if (src === 'alpaca_5m') return 5.5;
  if (src === 'candle_close') return 5;
  if (src === 'candle_mid') return 4;
  if (src === '1s') return 3;
  if (src === 'eod_archive') return 2.5;
  if (src === 'vault' || src === 'deribit') return 2;
  return 1;
}

export interface OrderflowFootprintChartProps {
  symbol: string;
  candles: OrderflowCandle[];
  timeframe: OrderflowTimeframe;
  bucketStep: number;
  candleLimit: number;
  endTs: number | null;
  lastUpdatedMs: number;
  autoRefresh: boolean;
  marketOpen?: boolean;
  historyBarsCount: number;
  liveTicksCount: number;
  localCachedCount: number;
  historySource?: string;
  unavailableReason?: string;
  gexLevels?: GexStrikeRow[];
  gexKeyLevels?: GexKeyLevel[];
  liveSpot?: number;
  callWallNq?: number | null;
  putWallNq?: number | null;
  gammaFlipNq?: number | null;
  netGex?: number | null;
  netDex?: number | null;
  premarketStatic?: PremarketStaticBaseline | null;
  vixSpot?: number;
  gexFeedMode?: GexFeedMode;
  onGexFeedModeChange?: (mode: GexFeedMode) => void;
  gexExpiry?: GexExpiryFilter;
  onGexExpiryChange?: (exp: GexExpiryFilter) => void;
  dataCoverage?: DataCoverageMetadata;
  isLoadingOlder?: boolean;
  highlightedDomPrice?: number | null;
  domBids?: { price: number; size: number }[];
  domAsks?: { price: number; size: number }[];
  depthFrames?: DepthHistoryFrame[];
  externalGexZoneFrames?: GexZoneFrame[];
  overlaySeries?: ChartOverlaySeries[];
  timezone?: ChartTimezone;
  onTimezoneChange?: (tz: ChartTimezone) => void;
  tradeMarkers?: BacktestChartMarker[];
  priceLines?: ChartPriceLine[];
  positionZones?: ChartPositionZone[];
  preservePanOnEndTsChange?: boolean;
  showCvdPaneDefault?: boolean;
  showFootprint?: boolean;
  onShowFootprintChange?: (show: boolean) => void;
  defaultColorway?: CandleColorway;
  canvasHeightOverride?: number;
  syncHoverTs?: number | null;
  syncHoverPrice?: number | null;
  onHoverCandleTsChange?: (ts: number | null) => void;
  pinnedGammaStrikes?: number[];
  intradayGexMigration?: PublicSnapshot['intraday_gex_migration'];
  jumpToBarActive?: boolean;
  onBarClick?: (bar: OrderflowCandle, idx: number, price: number) => void;
  onMarkerClick?: (marker: BacktestChartMarker, idx: number) => void;
  onPriceLineChange?: (line: ChartPriceLine, newPrice: number) => void;
  onHoverPriceChange?: (price: number | null) => void;
  onTimeframeChange: (tf: OrderflowTimeframe) => void;
  onBucketStepChange: (step: number) => void;
  onCandleLimitChange: (limit: number) => void;
  onEndTsChange: (endTs: number | null) => void;
  onNeedOlderHistory?: (oldestTs: number) => void;
  onNeedWindowFootprint?: (windowEndTs: number) => void;
  onSyncArchive?: () => Promise<void>;
  isSyncingArchive?: boolean;
  archiveSyncNote?: string;
  cloudDrawings?: ChartDrawing[];
  cloudFixedVp?: FixedVpRange | null;
  onCloudChartStateChange?: (symbol: string, drawings: ChartDrawing[], fixedVp: FixedVpRange | null) => void;
  cloudPrefs?: Record<string, unknown>;
  onCloudPrefsChange?: (prefs: Record<string, unknown>) => void;
}

function FibIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
      <line x1="2" y1="3" x2="14" y2="3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <line x1="2" y1="6.5" x2="14" y2="6.5" stroke="currentColor" strokeWidth="1.2" strokeDasharray="2 1.5" strokeLinecap="round" />
      <line x1="2" y1="9.5" x2="14" y2="9.5" stroke="currentColor" strokeWidth="1.2" strokeDasharray="2 1.5" strokeLinecap="round" />
      <line x1="2" y1="13" x2="14" y2="13" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <circle cx="4" cy="3" r="1.3" fill="currentColor" />
      <circle cx="12" cy="13" r="1.3" fill="currentColor" />
    </svg>
  );
}

const PRIMARY_TIMEFRAMES: OrderflowTimeframe[] = ['1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w', '1M'];
const SUBMINUTE_TIMEFRAMES: OrderflowTimeframe[] = ['1s', '5s', '15s', '30s'];
const STEP_OPTIONS = [
  { label: 'Auto', value: 0 },
  { label: '0.05', value: 0.05 },
  { label: '0.10', value: 0.1 },
  { label: '0.25', value: 0.25 },
  { label: '0.50', value: 0.5 },
  { label: '1.00', value: 1 },
  { label: '2.00', value: 2 },
  { label: '5.00', value: 5 },
  { label: '10.0', value: 10 },
  { label: '25.0', value: 25 },
];

const CANVAS_TOTAL_H = 720;
const PAD_TOP = 24;
const LEFT_PRICE_W = 54;
const TIME_STRIP_H = 22;

function getColorwaySpec(id: CandleColorway): ColorwaySpec {
  return CANDLE_COLORWAYS.find((c) => c.id === id) || CANDLE_COLORWAYS[0];
}

function distPointToSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function drawButterflyBar(
  ctx: CanvasRenderingContext2D,
  zeroX: number,
  centerY: number,
  signedVal: number,
  maxAbs: number,
  halfW: number,
  barH: number,
  isLight: boolean,
  opts?: {
    direction?: 'left' | 'right';
    alpha?: number;
    isHighlighted?: boolean;
    posFill?: string;
    negFill?: string;
    highlightColor?: string;
  },
) {
  if (!Number.isFinite(signedVal) || Math.abs(signedVal) <= 1e-9 || halfW < 4) return;
  const ratio = Math.min(Math.abs(signedVal) / Math.max(maxAbs, 1e-9), 1);
  const len = Math.max(ratio * halfW, 4);
  const isPos = signedVal >= 0;
  const goRight = opts?.direction ? opts.direction === 'right' : isPos;
  const h = Math.max(barH, 2.5);
  const yTop = centerY - h * 0.5;
  const r = Math.min(h * 0.42, 3.5);
  const x0 = goRight ? zeroX : zeroX - len;
  const x1 = goRight ? zeroX + len : zeroX;

  ctx.save();
  if (opts?.alpha !== undefined) ctx.globalAlpha = opts.alpha;
  ctx.fillStyle = isPos
    ? opts?.posFill || (isLight ? 'rgba(5, 150, 105, 0.88)' : 'rgba(45, 212, 191, 0.88)')
    : opts?.negFill || (isLight ? 'rgba(220, 38, 38, 0.88)' : 'rgba(244, 63, 94, 0.88)');

  ctx.beginPath();
  if (goRight) {
    ctx.moveTo(x0, yTop);
    ctx.lineTo(Math.max(x0, x1 - r), yTop);
    ctx.arcTo(x1, yTop, x1, yTop + r, r);
    ctx.lineTo(x1, Math.max(yTop + r, yTop + h - r));
    ctx.arcTo(x1, yTop + h, Math.max(x0, x1 - r), yTop + h, r);
    ctx.lineTo(x0, yTop + h);
  } else {
    ctx.moveTo(x1, yTop);
    ctx.lineTo(Math.min(x1, x0 + r), yTop);
    ctx.arcTo(x0, yTop, x0, yTop + r, r);
    ctx.lineTo(x0, Math.max(yTop + r, yTop + h - r));
    ctx.arcTo(x0, yTop + h, Math.min(x1, x0 + r), yTop + h, r);
    ctx.lineTo(x1, yTop + h);
  }
  ctx.closePath();
  ctx.fill();

  if (opts?.isHighlighted) {
    ctx.strokeStyle = opts.highlightColor || '#fbbf24';
    ctx.lineWidth = 1.25;
    ctx.stroke();
  }

  if (len >= 12 && h >= 5.5) {
    const dotR = Math.min(Math.max(h * 0.18, 1.3), 2.1);
    const dotX = goRight ? x1 - dotR - 2 : x0 + dotR + 2;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.9)';
    ctx.beginPath();
    ctx.arc(dotX, centerY, dotR, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

const EMPTY_GEX_LEVELS: GexStrikeRow[] = [];
const EMPTY_GEX_KEY_LEVELS: GexKeyLevel[] = [];
const EMPTY_DOM_LEVELS: { price: number; size: number }[] = [];
const EMPTY_DEPTH_FRAMES: DepthHistoryFrame[] = [];
const EMPTY_OVERLAY_SERIES: ChartOverlaySeries[] = [];
const EMPTY_TRADE_MARKERS: BacktestChartMarker[] = [];
const EMPTY_PRICE_LINES: ChartPriceLine[] = [];
const EMPTY_POSITION_ZONES: ChartPositionZone[] = [];
const EMPTY_PINNED_STRIKES: number[] = [];
const EMPTY_GEX_MIGRATION: PublicSnapshot['intraday_gex_migration'] = [];

export function OrderflowFootprintChart({
  symbol,
  candles,
  timeframe,
  bucketStep,
  candleLimit,
  endTs,
  lastUpdatedMs,
  autoRefresh,
  marketOpen = true,
  liveTicksCount,
  localCachedCount,
  unavailableReason = '',
  gexLevels = EMPTY_GEX_LEVELS,
  gexKeyLevels = EMPTY_GEX_KEY_LEVELS,
  liveSpot = 0,
  callWallNq = null,
  putWallNq = null,
  gammaFlipNq = null,
  netGex = null,
  netDex = null,
  premarketStatic = null,
  vixSpot = 0,
  gexFeedMode: gexFeedModeProp,
  onGexFeedModeChange,
  gexExpiry = 'all',
  onGexExpiryChange,
  dataCoverage,
  isLoadingOlder = false,
  highlightedDomPrice = null,
  domBids = EMPTY_DOM_LEVELS,
  domAsks = EMPTY_DOM_LEVELS,
  depthFrames = EMPTY_DEPTH_FRAMES,
  externalGexZoneFrames,
  overlaySeries: externalOverlaySeries = EMPTY_OVERLAY_SERIES,
  timezone: timezoneProp,
  onTimezoneChange,
  tradeMarkers = EMPTY_TRADE_MARKERS,
  priceLines = EMPTY_PRICE_LINES,
  positionZones = EMPTY_POSITION_ZONES,
  preservePanOnEndTsChange = false,
  showCvdPaneDefault = true,
  showFootprint: showFootprintProp,
  onShowFootprintChange,
  defaultColorway,
  canvasHeightOverride,
  syncHoverTs = null,
  syncHoverPrice = null,
  onHoverCandleTsChange,
  pinnedGammaStrikes = EMPTY_PINNED_STRIKES,
  intradayGexMigration = EMPTY_GEX_MIGRATION,
  jumpToBarActive = false,
  onBarClick,
  onMarkerClick,
  onPriceLineChange,
  onHoverPriceChange,
  onTimeframeChange,
  onBucketStepChange,
  onCandleLimitChange,
  onEndTsChange,
  onNeedOlderHistory,
  onNeedWindowFootprint,
  onSyncArchive,
  isSyncingArchive = false,
  archiveSyncNote = '',
  cloudDrawings,
  cloudFixedVp,
  onCloudChartStateChange,
  cloudPrefs,
  onCloudPrefsChange,
}: OrderflowFootprintChartProps) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const crosshairCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const pointerPosRef = useRef<{ x: number; y: number; snapped?: boolean } | null>(null);
  const rafDrawRef = useRef<number | null>(null);
  const dragRafRef = useRef<number | null>(null);
  const pendingDragRef = useRef<{
    panBars?: number;
    autoFitY?: boolean;
    yCenter?: number | null;
    ySpan?: number | null;
  } | null>(null);
  const liveDragViewportRef = useRef<{
    panBars?: number;
    autoFitY?: boolean;
    yCenter?: number | null;
    ySpan?: number | null;
  } | null>(null);
  const lastDragCommitRef = useRef<{
    panBars?: number;
    autoFitY?: boolean;
    yCenter?: number | null;
    ySpan?: number | null;
  } | null>(null);
  const drawMainChartRef = useRef<() => void>(() => {});
  const textWidthCacheRef = useRef<Map<string, number>>(new Map());
  const zoneSlicesCacheRef = useRef<{
    key: string;
    dayPeakGexMap: Map<string, number>;
    dayPeakDexMap: Map<string, number>;
    items: Array<{
      barIdx: number;
      isFirstSub: boolean;
      subFrac0: number;
      subFrac1: number;
      t: number;
      dayKey: string;
      source: GexZoneFrame['source'];
      cw: number | null;
      pw: number | null;
      flip: number | null;
      strikes: Array<{ s: number; g: number; d: number }>;
    }>;
  } | null>(null);
  const paintCrosshairOverlayRef = useRef<() => void>(() => {});
  const settingsRef = useRef<HTMLDivElement | null>(null);
  const paletteRef = useRef<HTMLDivElement | null>(null);
  const lastSyncHoverTsRef = useRef<number | null>(null);

  const onCloudPrefsChangeRef = useRef(onCloudPrefsChange);
  onCloudPrefsChangeRef.current = onCloudPrefsChange;
  const onCloudChartStateChangeRef = useRef(onCloudChartStateChange);
  onCloudChartStateChangeRef.current = onCloudChartStateChange;
  const onNeedOlderHistoryRef = useRef(onNeedOlderHistory);
  onNeedOlderHistoryRef.current = onNeedOlderHistory;
  const onNeedWindowFootprintRef = useRef(onNeedWindowFootprint);
  onNeedWindowFootprintRef.current = onNeedWindowFootprint;
  const onCandleLimitChangeRef = useRef(onCandleLimitChange);
  onCandleLimitChangeRef.current = onCandleLimitChange;
  const onHoverCandleTsChangeRef = useRef(onHoverCandleTsChange);
  onHoverCandleTsChangeRef.current = onHoverCandleTsChange;
  const onHoverPriceChangeRef = useRef(onHoverPriceChange);
  onHoverPriceChangeRef.current = onHoverPriceChange;
  const onPriceLineChangeRef = useRef(onPriceLineChange);
  onPriceLineChangeRef.current = onPriceLineChange;
  const prefsMountedRef = useRef<boolean>(false);

  const baseDrawSym = useMemo(() => symbol.replace(/\s+(REPLAY|AUTO BACKTEST|SPLIT|REVIEW)$/i, '').trim() || symbol, [symbol]);
  const isExternalBacktestChart = useMemo(() => /\b(REPLAY|AUTO BACKTEST|SPLIT|REVIEW)\b/i.test(symbol), [symbol]);
  const savedPrefs = useMemo(() => {
    try {
      const raw = localStorage.getItem('deepgex_chart_prefs_v1');
      if (raw) return { ...(JSON.parse(raw) as Record<string, unknown>), ...(cloudPrefs || {}) };
    } catch {
      // ignore storage errors
    }
    return { ...(cloudPrefs || {}) } as Record<string, unknown>;
  }, [cloudPrefs]);

  const [internalTimezone, setInternalTimezone] = useState<ChartTimezone>(() => {
    const pTz = savedPrefs.timezone;
    if (pTz === 'ET' || pTz === 'UTC' || pTz === 'LOC') return pTz;
    try {
      const stored = localStorage.getItem('deepgex_timezone_v1');
      if (stored === 'ET' || stored === 'UTC' || stored === 'LOC') return stored;
    } catch {
      // ignore storage errors
    }
    return 'ET';
  });
  const activeTz: ChartTimezone = timezoneProp || internalTimezone;
  const handleTimezoneSelect = useCallback(
    (tz: ChartTimezone) => {
      setInternalTimezone(tz);
      try {
        localStorage.setItem('deepgex_timezone_v1', tz);
      } catch {
        // ignore storage errors
      }
      onTimezoneChange?.(tz);
    },
    [onTimezoneChange],
  );

  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const [viewportH, setViewportH] = useState<number>(() => (typeof window !== 'undefined' ? window.innerHeight : 860));

  const [chartTheme, setChartTheme] = useState<ChartTheme>(() => (savedPrefs.chartTheme === 'classic' ? 'classic' : 'dark'));
  const [candleColorway, setCandleColorway] = useState<CandleColorway>(() => {
    if (defaultColorway && CANDLE_COLORWAYS.some((c) => c.id === defaultColorway)) return defaultColorway;
    if (typeof savedPrefs.candleColorway === 'string' && CANDLE_COLORWAYS.some((c) => c.id === savedPrefs.candleColorway)) {
      return savedPrefs.candleColorway as CandleColorway;
    }
    try {
      const saved = localStorage.getItem('deepgex_candle_colorway') as CandleColorway | null;
      if (saved && CANDLE_COLORWAYS.some((c) => c.id === saved)) return saved;
    } catch {
      // ignore storage errors
    }
    return 'red_green';
  });

  useEffect(() => {
    if (defaultColorway && CANDLE_COLORWAYS.some((c) => c.id === defaultColorway)) {
      setCandleColorway((prev) => (prev === defaultColorway ? prev : defaultColorway));
    }
  }, [defaultColorway]);

  const summaryMode = 'compact' as const;
  const [minCellVol, setMinCellVol] = useState<number>(0);

  // TradingView-style 2D pan & zoom state
  const [panBars, setPanBars] = useState<number>(0);
  const [autoFitY, setAutoFitY] = useState<boolean>(true);
  const [yCenterOverride, setYCenterOverride] = useState<number | null>(null);
  const [ySpanOverride, setYSpanOverride] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState<boolean>(false);

  // Embedded Inside-Plot Profiles & Indicators Config
  const [showGexDeltaCol, setShowGexDeltaCol] = useState<boolean>(() =>
    typeof savedPrefs.showGexDeltaCol === 'boolean' ? savedPrefs.showGexDeltaCol : true,
  );
  const [showDomCol, setShowDomCol] = useState<boolean>(() =>
    typeof savedPrefs.showDomCol === 'boolean' ? savedPrefs.showDomCol : true,
  );
  const [domCfg, setDomCfg] = useState<DomDepthCfg>(() => {
    const raw = savedPrefs.domCfg as Partial<DomDepthCfg> | undefined;
    return {
      enabled: typeof savedPrefs.showDomCol === 'boolean' ? savedPrefs.showDomCol : raw?.enabled ?? true,
      visible: raw?.visible ?? true,
      labelMinSize: typeof raw?.labelMinSize === 'number' ? raw.labelMinSize : 25,
      maxWidthPx: typeof raw?.maxWidthPx === 'number' ? raw.maxWidthPx : 148,
      maxLevels: typeof raw?.maxLevels === 'number' ? Math.max(10, Math.min(200, raw.maxLevels)) : 120,
      minSizeFilter: typeof raw?.minSizeFilter === 'number' ? Math.max(0, raw.minSizeFilter) : 0,
      showPullStack: raw?.showPullStack ?? true,
      showSpoofAlerts: false,
    };
  });
  const [showTpoCol, setShowTpoCol] = useState<boolean>(() => Boolean(savedPrefs.showTpoCol));
  const [showLeftVp, setShowLeftVp] = useState<boolean>(() =>
    typeof savedPrefs.showLeftVp === 'boolean' ? savedPrefs.showLeftVp : true,
  );
  const [showCvdPane, setShowCvdPane] = useState<boolean>(() =>
    typeof savedPrefs.showCvdPane === 'boolean' ? savedPrefs.showCvdPane : showCvdPaneDefault,
  );
  const [cvdVisible, setCvdVisible] = useState<boolean>(true);
  const [bubblesCfg, setBubblesCfg] = useState<BubblesIndicatorCfg>(() => {
    const raw = savedPrefs.bubblesCfg as Partial<BubblesIndicatorCfg> | undefined;
    return {
      enabled: raw?.enabled ?? false,
      visible: raw?.visible ?? true,
      showAbsorption: raw?.showAbsorption ?? true,
      showExhaustion: raw?.showExhaustion ?? false,
      bullColor: raw?.bullColor ?? '#10b981',
      bearColor: raw?.bearColor ?? '#f43f5e',
      minLots: typeof raw?.minLots === 'number' ? Math.max(1, raw.minLots) : 15,
      volRatio: typeof raw?.volRatio === 'number' ? Math.max(1.1, raw.volRatio) : 1.5,
      sizeScale: typeof raw?.sizeScale === 'number' ? Math.max(0.4, Math.min(2.5, raw.sizeScale)) : 1.0,
      opacity: typeof raw?.opacity === 'number' ? Math.max(0.2, Math.min(1, raw.opacity)) : 0.88,
    };
  });

  // Indicators Suite + Custom Style
  const [indicatorsTab, setIndicatorsTab] = useState<IndicatorPanelView>('all');
  // Custom PineScript v5 Indicators (shared with Auto Backtester via localStorage)
  const [savedPineScripts, setSavedPineScripts] = useState<SavedPineIndicator[]>(() => loadSavedPineIndicators());
  const [pineEditorId, setPineEditorId] = useState<string | null>(null);
  const [pineEditorName, setPineEditorName] = useState<string>('');
  const [pineEditorCode, setPineEditorCode] = useState<string>(PINE_V5_TEMPLATES[0].code);
  const [pineEditorNotice, setPineEditorNotice] = useState<string | null>(null);
  type GexStabilityCfg = {
    spotPct: number;
    wallPct: number;
    netGexPct: number;
    softRefreshSec: number;
    softSpotPct: number;
    softWallPct: number;
    softNetGexPct: number;
    checkIntervalSec: number;
  };
  const [gexStabCfg, setGexStabCfg] = useState<GexStabilityCfg>({
    spotPct: 0.12,
    wallPct: 0.10,
    netGexPct: 6,
    softRefreshSec: 45,
    softSpotPct: 0.05,
    softWallPct: 0.04,
    softNetGexPct: 2.5,
    checkIntervalSec: 3,
  });
  const [gexStabBusy, setGexStabBusy] = useState<boolean>(false);
  const [gexStabNote, setGexStabNote] = useState<string>('');
  const [gexStepStats, setGexStepStats] = useState<{ steps: number; total: number }>({ steps: 0, total: 0 });
  const gexStepStatsRef = useRef<{ steps: number; total: number }>({ steps: 0, total: 0 });
  const gexWallGateRef = useRef<{
    key: string;
    anchoredAtMs: number;
    spot: number;
    netGex: number;
    cw: number | null;
    pw: number | null;
    flip: number | null;
    rows: GexStrikeRow[];
  } | null>(null);
  const loadGexStabilityConfig = useCallback(async () => {
    try {
      const res = await fetch('/api/gex/stability-config');
      if (res.ok) {
        const data = await res.json();
        if (data?.config) setGexStabCfg(data.config);
      }
    } catch {
      // non-fatal
    }
  }, []);
  const saveGexStability = useCallback(async (patch: Partial<GexStabilityCfg> | { reset: true }) => {
    setGexStabBusy(true);
    setGexStabNote('');
    // Immediately clear client locks and cached ribbons so the new preset takes effect on the next frame
    touchLockRef.current = { sym: '', cw: null, pw: null, flip: null };
    gexWallGateRef.current = null;
    zoneSlicesCacheRef.current = null;
    try {
      const res = await fetch('/api/gex/stability-config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (res.ok) {
        const data = await res.json();
        if (data?.config) setGexStabCfg(data.config);
        setGexStabNote('Saved — active now');
      } else {
        setGexStabNote('Save failed');
      }
    } catch {
      setGexStabNote('Network error');
    } finally {
      setGexStabBusy(false);
    }
  }, []);
  useEffect(() => {
    void loadGexStabilityConfig();
  }, [loadGexStabilityConfig]);
  useEffect(() => {
    if (indicatorsTab === 'gex') {
      void loadGexStabilityConfig();
    }
  }, [indicatorsTab, loadGexStabilityConfig]);
  const [indicatorSearch, setIndicatorSearch] = useState<string>('');
  const [styleCfg, setStyleCfg] = useState<ChartStyleCfg>(() => {
    const raw = savedPrefs.styleCfg as Partial<ChartStyleCfg> | undefined;
    return {
      candleOpacity: typeof raw?.candleOpacity === 'number' ? Math.max(0.15, Math.min(1, raw.candleOpacity)) : 1,
      wickOpacity: typeof raw?.wickOpacity === 'number' ? Math.max(0.15, Math.min(1, raw.wickOpacity)) : 0.9,
      cellTextOpacity: typeof raw?.cellTextOpacity === 'number' ? Math.max(0.25, Math.min(1, raw.cellTextOpacity)) : 1,
      showCountdown: raw?.showCountdown ?? true,
      sessionShading: raw?.sessionShading ?? true,
      footprintMode: (raw?.footprintMode as FootprintDisplayMode) ?? 'bid_ask',
    };
  });

  const [rsiCfg, setRsiCfg] = useState<{ enabled: boolean; visible: boolean; period: number; ob: number; os: number }>(() => {
    const raw = savedPrefs.rsiCfg as Partial<{ enabled: boolean; visible: boolean; period: number; ob: number; os: number }> | undefined;
    return {
      enabled: raw?.enabled ?? false,
      visible: raw?.visible ?? true,
      period: typeof raw?.period === 'number' ? raw.period : 14,
      ob: typeof raw?.ob === 'number' ? raw.ob : 70,
      os: typeof raw?.os === 'number' ? raw.os : 30,
    };
  });

  const [vwapCfg, setVwapCfg] = useState<VwapIndicatorCfg>(() => {
    const raw = savedPrefs.vwapCfg as Partial<VwapIndicatorCfg> | undefined;
    return {
      enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : typeof savedPrefs.showVwap === 'boolean' ? savedPrefs.showVwap : true,
      visible: raw?.visible ?? true,
      anchor: raw?.anchor ?? 'daily',
      source: raw?.source ?? 'hlc3',
      lineColor: raw?.lineColor ?? '#38bdf8',
      band1Enabled: raw?.band1Enabled ?? true,
      band1Mult: typeof raw?.band1Mult === 'number' ? raw.band1Mult : 1.0,
      band1Color: raw?.band1Color ?? '#22c55e',
      band2Enabled: raw?.band2Enabled ?? true,
      band2Mult: typeof raw?.band2Mult === 'number' ? raw.band2Mult : 2.0,
      band2Color: raw?.band2Color ?? '#f59e0b',
      band3Enabled: raw?.band3Enabled ?? false,
      band3Mult: typeof raw?.band3Mult === 'number' ? raw.band3Mult : 3.0,
      band3Color: raw?.band3Color ?? '#f43f5e',
      fillBands: raw?.fillBands ?? true,
      showHistoric: raw?.showHistoric ?? true,
      autoSwingHigh: raw?.autoSwingHigh ?? false,
      autoSwingLow: raw?.autoSwingLow ?? false,
      swingLookback: typeof raw?.swingLookback === 'number' ? raw.swingLookback : 12,
      showBandLabels: raw?.showBandLabels ?? true,
    };
  });

  const [hvnCfg, setHvnCfg] = useState<HvnIndicatorCfg>(() => {
    const raw = savedPrefs.hvnCfg as Partial<HvnIndicatorCfg> | undefined;
    return {
      enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : typeof savedPrefs.showHvn === 'boolean' ? savedPrefs.showHvn : true,
      visible: raw?.visible ?? true,
      minImbalancePct: typeof raw?.minImbalancePct === 'number' ? raw.minImbalancePct : 55,
      volRatioThreshold: typeof raw?.volRatioThreshold === 'number' ? raw.volRatioThreshold : 1.35,
      maxZones: typeof raw?.maxZones === 'number' ? raw.maxZones : 14,
      hideMitigated: raw?.hideMitigated ?? false,
      showBadges: raw?.showBadges ?? true,
      showHistoric: raw?.showHistoric ?? true,
      historicBars: typeof raw?.historicBars === 'number' ? Math.max(40, Math.min(3000, raw.historicBars)) : 400,
    };
  });

  const [anchoredVpCfg, setAnchoredVpCfg] = useState<AnchoredVpCfg>(() => {
    const raw = savedPrefs.anchoredVpCfg as Partial<AnchoredVpCfg> | undefined;
    return {
      enabled: raw?.enabled ?? true,
      visible: raw?.visible ?? true,
      anchor: raw?.anchor ?? 'daily',
      bars: typeof raw?.bars === 'number' ? Math.max(2, Math.min(500, raw.bars)) : 48,
      vaPct: typeof raw?.vaPct === 'number' ? Math.max(50, Math.min(95, raw.vaPct)) : 70,
      widthPct: typeof raw?.widthPct === 'number' ? Math.max(10, Math.min(65, raw.widthPct)) : 28,
      showPoc: raw?.showPoc ?? true,
      showVaLines: raw?.showVaLines ?? true,
      vaColor: raw?.vaColor ?? '#38bdf8',
      pocColor: raw?.pocColor ?? '#f59e0b',
      showDevelopingVa: raw?.showDevelopingVa ?? false,
      nodeColorMode: raw?.nodeColorMode ?? 'total',
    };
  });

  const [compositeVpCfg, setCompositeVpCfg] = useState<CompositeVpCfg>(() => {
    const raw = savedPrefs.compositeVpCfg as Partial<CompositeVpCfg> | undefined;
    return {
      enabled: raw?.enabled ?? false,
      visible: raw?.visible ?? true,
      lookbackDays: typeof raw?.lookbackDays === 'number' ? raw.lookbackDays : 5,
      vaPct: typeof raw?.vaPct === 'number' ? raw.vaPct : 70,
      widthPx: typeof raw?.widthPx === 'number' ? raw.widthPx : 92,
      showPoc: raw?.showPoc ?? true,
      showVaLines: raw?.showVaLines ?? true,
      vaColor: raw?.vaColor ?? '#818cf8',
      pocColor: raw?.pocColor ?? '#fbbf24',
      nodeColorMode: raw?.nodeColorMode ?? 'total',
    };
  });

  const [simpleTpoCfg, setSimpleTpoCfg] = useState<SimpleTpoCfg>(() => {
    const raw = savedPrefs.simpleTpoCfg as Partial<SimpleTpoCfg> | undefined;
    return {
      enabled: raw?.enabled ?? false,
      visible: raw?.visible ?? true,
      anchor: raw?.anchor ?? 'daily',
      blockMinutes: typeof raw?.blockMinutes === 'number' ? raw.blockMinutes : 30,
      showPoc: raw?.showPoc ?? true,
      showVa: raw?.showVa ?? true,
      opacity: typeof raw?.opacity === 'number' ? raw.opacity : 0.72,
      color: raw?.color ?? '#a78bfa',
      pocColor: raw?.pocColor ?? '#f59e0b',
    };
  });

  const [deltaFlipCfg, setDeltaFlipCfg] = useState<DeltaFlipCfg>(() => {
    const raw = savedPrefs.deltaFlipCfg as Partial<DeltaFlipCfg> | undefined;
    return {
      enabled: raw?.enabled ?? false,
      visible: raw?.visible ?? true,
      minDeltaMag: typeof raw?.minDeltaMag === 'number' ? raw.minDeltaMag : 25,
      bullColor: raw?.bullColor ?? '#22c55e',
      bearColor: raw?.bearColor ?? '#f43f5e',
      showLabels: raw?.showLabels ?? true,
    };
  });

  const [poorHlCfg, setPoorHlCfg] = useState<PoorHighLowCfg>(() => {
    const raw = savedPrefs.poorHlCfg as Partial<PoorHighLowCfg> | undefined;
    return {
      enabled: raw?.enabled ?? false,
      visible: raw?.visible ?? true,
      toleranceTicks: typeof raw?.toleranceTicks === 'number' ? raw.toleranceTicks : 2,
      hideMitigated: raw?.hideMitigated ?? false,
      highColor: raw?.highColor ?? '#f59e0b',
      lowColor: raw?.lowColor ?? '#06b6d4',
    };
  });

  const [orbCfg, setOrbCfg] = useState<OrbCfg>(() => {
    const raw = savedPrefs.orbCfg as Partial<OrbCfg> | undefined;
    return {
      enabled: raw?.enabled ?? false,
      visible: raw?.visible ?? true,
      durationMins: raw?.durationMins === 5 || raw?.durationMins === 15 || raw?.durationMins === 30 || raw?.durationMins === 60 ? raw.durationMins : 15,
      showMid: raw?.showMid ?? true,
      showTargets: raw?.showTargets ?? true,
      showHistoric: raw?.showHistoric ?? false,
      boxColor: raw?.boxColor ?? '#38bdf8',
    };
  });

  const [gexTrailCfg, setGexTrailCfg] = useState<GexTrailCfg>(() => {
    const raw = savedPrefs.gexTrailCfg as Partial<GexTrailCfg> | undefined;
    return {
      show15mTrail: raw?.show15mTrail ?? false,
      showDexZones: raw?.showDexZones ?? true,
      showTouchInteractions: false,
      touchLockRadiusMult: typeof raw?.touchLockRadiusMult === 'number' ? Math.max(0, Math.min(3, raw.touchLockRadiusMult)) : 1.0,
      cwColor: raw?.cwColor ?? '#10b981',
      pwColor: raw?.pwColor ?? '#f43f5e',
      flipColor: raw?.flipColor ?? '#a78bfa',
      lineWidth: typeof raw?.lineWidth === 'number' ? raw.lineWidth : 1.4,
      lineStyle: raw?.lineStyle === 'solid' ? 'solid' : 'dashed',
    };
  });
  // GEX highlights (zone ribbons behind candles) removed per design: stick cleanly to right-hand strike lines + butterfly clouds.
  const gexDisplayMode: GexDisplayMode = 'lines';
  const [gexLevelFilter, setGexLevelFilter] = useState<{
    showCw: boolean;
    showPw: boolean;
    showFlip: boolean;
    showGexPos: boolean;
    showGexNeg: boolean;
    showDexPos: boolean;
    showDexNeg: boolean;
    ranks: number[];
    hiddenStrikes: number[];
  }>(() => {
    const raw = savedPrefs.gexLevelFilter as
      | Partial<{
          showCw: boolean;
          showPw: boolean;
          showFlip: boolean;
          showGexPos: boolean;
          showGexNeg: boolean;
          showDexPos: boolean;
          showDexNeg: boolean;
          ranks: number[];
          hiddenStrikes: number[];
        }>
      | undefined;
    const ranks = Array.isArray(raw?.ranks)
      ? Array.from(new Set(raw!.ranks.map((n) => Math.max(1, Math.min(7, Math.round(Number(n))))).filter(Number.isFinite)))
      : [1, 2, 3, 4, 5, 6, 7];
    const hiddenStrikes = Array.isArray(raw?.hiddenStrikes)
      ? raw!.hiddenStrikes.map(Number).filter(Number.isFinite)
      : [];
    return {
      showCw: raw?.showCw !== false,
      showPw: raw?.showPw !== false,
      showFlip: raw?.showFlip !== false,
      showGexPos: raw?.showGexPos !== false,
      showGexNeg: raw?.showGexNeg !== false,
      showDexPos: raw?.showDexPos !== false,
      showDexNeg: raw?.showDexNeg !== false,
      ranks,
      hiddenStrikes,
    };
  });
  const showCountdownRef = useRef<boolean>(Boolean(styleCfg.showCountdown));
  showCountdownRef.current = Boolean(styleCfg.showCountdown);
  const [gexHistoricDays, setGexHistoricDays] = useState<number>(() => {
    if (typeof savedPrefs.gexHistoricDays === 'number' && Number.isFinite(savedPrefs.gexHistoricDays)) {
      if (savedPrefs.showHistoricDailyGex === false && savedPrefs.gexHistoricDays > 0) return 0;
      return Math.max(0, Math.min(7300, Math.round(savedPrefs.gexHistoricDays)));
    }
    return 1095;
  });

  const [sessionLevelsCfg, setSessionLevelsCfg] = useState<SessionLevelsCfg>(() => {
    const raw = savedPrefs.sessionLevelsCfg as Partial<SessionLevelsCfg> | undefined;
    return {
      enabled: raw?.enabled ?? true,
      visible: raw?.visible ?? true,
      showNakedPocs: raw?.showNakedPocs ?? true,
      showDevelopingVa: raw?.showDevelopingVa ?? true,
      showPriorDay: raw?.showPriorDay ?? true,
      showOvernight: raw?.showOvernight ?? true,
      showInitialBalance: raw?.showInitialBalance ?? true,
      showHistoric: raw?.showHistoric ?? false,
    };
  });

  const [internalShowFootprint, setInternalShowFootprint] = useState<boolean>(() =>
    typeof savedPrefs.showFootprint === 'boolean' ? savedPrefs.showFootprint : true,
  );
  const [exactTicksOnly, setExactTicksOnly] = useState<boolean>(() =>
    typeof savedPrefs.exactTicksOnly === 'boolean' ? savedPrefs.exactTicksOnly : false,
  );
  const effectiveShowFootprint = showFootprintProp !== undefined ? showFootprintProp : internalShowFootprint;
  const handleToggleFootprint = useCallback(
    (nextVal: boolean) => {
      setInternalShowFootprint(nextVal);
      onShowFootprintChange?.(nextVal);
    },
    [onShowFootprintChange],
  );

  const [gexVisible, setGexVisible] = useState<boolean>(true);
  const [localButterflyPair, setLocalButterflyPair] = useState<ButterflyCloudPair | null>(() =>
    readSavedButterflyPair(cloudPrefs),
  );
  const activeButterflyPair = useMemo<ButterflyCloudPair | null>(
    () => (cloudPrefs?.butterflyClouds ? readSavedButterflyPair(cloudPrefs) : localButterflyPair),
    [cloudPrefs, localButterflyPair],
  );
  const [localVpButterflyTfs, setLocalVpButterflyTfs] = useState<VpButterflyTfTuple>(() =>
    readLocalVpButterflyTfs(),
  );
  const vpButterflyTfs = useMemo<VpButterflyTfTuple>(() => {
    if (cloudPrefs?.vpButterflyTfs) {
      return sanitizeVpButterflyTfTuple(cloudPrefs.vpButterflyTfs);
    }
    return localVpButterflyTfs;
  }, [cloudPrefs, localVpButterflyTfs]);
  const [vpPickerState, setVpPickerState] = useState<
    Record<0 | 1 | 2, { step: 'unit' | 'amount' | 'done'; unit: VpButterflyUnit | null }>
  >(() => {
    const pair = readSavedButterflyPair(cloudPrefs);
    const tfs = cloudPrefs?.vpButterflyTfs
      ? sanitizeVpButterflyTfTuple(cloudPrefs.vpButterflyTfs)
      : readLocalVpButterflyTfs();
    const init = (slot: 0 | 1 | 2) => ({
      step: (pair?.[slot] === 'volume_delta' && !tfs[slot] ? 'unit' : 'done') as 'unit' | 'amount' | 'done',
      unit: null as VpButterflyUnit | null,
    });
    return { 0: init(0), 1: init(1), 2: init(2) };
  });
  const [vpLiveTick, setVpLiveTick] = useState<number>(0);
  const vpLastLiveSigRef = useRef<string>('');
  const handleButterflyPairChange = useCallback(
    (next: ButterflyCloudPair) => {
      const prev = activeButterflyPair;
      setVpPickerState((cur) => {
        const updated = { ...cur };
        ([0, 1, 2] as const).forEach((s) => {
          if (next[s] === 'volume_delta' && prev?.[s] !== 'volume_delta') {
            updated[s] = { step: 'unit', unit: null };
          } else if (next[s] !== 'volume_delta') {
            updated[s] = { step: 'done', unit: null };
          }
        });
        return updated;
      });
      setLocalButterflyPair(next);
      writeLocalButterflyPair(next);
      onCloudPrefsChangeRef.current?.({ butterflyClouds: next });
    },
    [activeButterflyPair],
  );
  const handleVpButterflyTfSelect = useCallback(
    (slot: 0 | 1 | 2, tf: VpButterflyTimeframe) => {
      const next: VpButterflyTfTuple = [vpButterflyTfs[0], vpButterflyTfs[1], vpButterflyTfs[2]];
      next[slot] = tf;
      setLocalVpButterflyTfs(next);
      writeLocalVpButterflyTfs(next);
      onCloudPrefsChangeRef.current?.({ vpButterflyTfs: next });
      setVpPickerState((cur) => ({ ...cur, [slot]: { step: 'done', unit: tf.unit } }));
    },
    [vpButterflyTfs],
  );
  const [wingHover, setWingHover] = useState<{
    cloudId: ButterflyCloudId;
    strikeKey: number;
    label: string;
    metric: 'gex' | 'dex' | 'vp_delta';
    strike: number;
    nqStrike: number;
    putVal: number | null;
    callVal: number | null;
    netVal: number;
    callOi: number;
    putOi: number;
    confPct: number | null;
    isCw: boolean;
    isPw: boolean;
    isFlip: boolean;
    isPeakPosDex?: boolean;
    isPeakNegDex?: boolean;
    isSpot?: boolean;
    vpVol?: number;
    vpDelta?: number;
    vpPosDelta?: number;
    vpNegDelta?: number;
    vpSide?: 'delta' | 'volume';
    vpIsPoc?: boolean;
    vpInVa?: boolean;
    vpTfLabel?: string;
    vpCandles?: number;
    x: number;
    y: number;
  } | null>(null);
  const [showGexLevelLines, setShowGexLevelLines] = useState<boolean>(() =>
    typeof savedPrefs.showGexLevelLines === 'boolean' ? savedPrefs.showGexLevelLines : true,
  );
  const [showWallLines, setShowWallLines] = useState<boolean>(() =>
    typeof savedPrefs.showWallLines === 'boolean' ? savedPrefs.showWallLines : true,
  );
  const [showGexZones, setShowGexZones] = useState<boolean>(() =>
    typeof savedPrefs.showGexZones === 'boolean' ? savedPrefs.showGexZones : true,
  );
  const [showDexZones, setShowDexZones] = useState<boolean>(() =>
    typeof savedPrefs.showDexZones === 'boolean' ? savedPrefs.showDexZones : true,
  );
  const [internalGexFeedMode, setInternalGexFeedMode] = useState<GexFeedMode>('delayed');
  const activeGexFeedMode: GexFeedMode =
    gexFeedModeProp === 'static' || gexFeedModeProp === 'delayed' || gexFeedModeProp === 'both'
      ? gexFeedModeProp
      : internalGexFeedMode;
  const setGexFeedMode = useCallback(
    (next: GexFeedMode) => {
      if (onGexFeedModeChange) onGexFeedModeChange(next);
      else setInternalGexFeedMode(next);
    },
    [onGexFeedModeChange],
  );

  const [showGex15mWalls, setShowGex15mWalls] = useState<boolean>(() =>
    typeof savedPrefs.showGex15mWalls === 'boolean' ? savedPrefs.showGex15mWalls : true,
  );
  const [showGexDailyWalls, setShowGexDailyWalls] = useState<boolean>(() =>
    typeof savedPrefs.showGexDailyWalls === 'boolean' ? savedPrefs.showGexDailyWalls : true,
  );
  const [vaultHistoryDays, setVaultHistoryDays] = useState<GexVaultSessionDay[]>([]);
  const [vaultHistoryMeta, setVaultHistoryMeta] = useState<{ total: number; earliestIso: string | null }>({
    total: 0,
    earliestIso: null,
  });
  const [gexFramesVersion, setGexFramesVersion] = useState<number>(0);
  const [gexZoneFramesMeta, setGexZoneFramesMeta] = useState<{ count: number; earliestIso: string | null }>({
    count: 0,
    earliestIso: null,
  });
  const gexZoneFramesRef = useRef<GexZoneFrame[]>([]);
  const dailyFramesCacheRef = useRef<Map<string, GexZoneFrame>>(new Map());
  const lastZoneVisualBumpRef = useRef<number>(0);
  const prevChainUpdatedMsRef = useRef<number>(0);
  const prevRecordedBarTRef = useRef<number | null>(null);
  const midCapturedBarTRef = useRef<number | null>(null);
  const lastIdbGexFlushRef = useRef<number>(0);
  const activeCandlesLatestRef = useRef<OrderflowCandle[]>([]);
  const liveGexLatestRef = useRef<{
    delayedRows: GexStrikeRow[];
    staticRows: GexStrikeRow[];
    delayedWalls: { cw: number | null; pw: number | null; flip: number | null; netGex: number | null; netDex: number | null };
    staticWalls: { cw: number | null; pw: number | null; flip: number | null; netGex: number | null; netDex: number | null };
    curSpot: number;
  } | null>(null);
  const touchLockRef = useRef<{
    sym: string;
    cw: number | null;
    pw: number | null;
    flip: number | null;
  }>({ sym: '', cw: null, pw: null, flip: null });
  const fetchedZonesSpanRef = useRef<{ sym: string; from: number; to: number; days: number }>({
    sym: '',
    from: 0,
    to: 0,
    days: -1,
  });
  const [showDex15mWalls, setShowDex15mWalls] = useState<boolean>(() =>
    typeof savedPrefs.showDex15mWalls === 'boolean' ? savedPrefs.showDex15mWalls : true,
  );
  const [showDexDailyWalls, setShowDexDailyWalls] = useState<boolean>(() =>
    typeof savedPrefs.showDexDailyWalls === 'boolean' ? savedPrefs.showDexDailyWalls : true,
  );

  const [vpSnapshots, setVpSnapshots] = useState<FixedVpSnapshot[]>(() => {
    try {
      const raw = localStorage.getItem(`deepgex_vp_snapshots_${baseDrawSym}`);
      if (raw) return JSON.parse(raw) as FixedVpSnapshot[];
    } catch {
      // ignore
    }
    return [];
  });
  const [snapshotNameDraft, setSnapshotNameDraft] = useState<string>('');
  const [drawingTemplates, setDrawingTemplates] = useState<DrawingTemplate[]>(() => {
    try {
      const raw = localStorage.getItem('deepgex_drawing_templates_v1');
      if (raw) return JSON.parse(raw) as DrawingTemplate[];
    } catch {
      // ignore
    }
    return [
      { id: 'tpl-key', name: 'Key Level Gold', color: '#f59e0b', lineWidth: 2, dashed: false },
      { id: 'tpl-liq', name: 'Liquidity Dashed', color: '#38bdf8', lineWidth: 1.5, dashed: true },
    ];
  });
  const [tplNameDraft, setTplNameDraft] = useState<string>('');

  const [drawingsDropdownOpen, setDrawingsDropdownOpen] = useState<boolean>(false);
  const drawingsDropdownRef = useRef<HTMLDivElement | null>(null);
  const [replayActive, setReplayActive] = useState<boolean>(false);
  const [replayPlaying, setReplayPlaying] = useState<boolean>(false);
  const [replayPickMode, setReplayPickMode] = useState<boolean>(false);
  const [replayBarIdx, setReplayBarIdx] = useState<number>(0);
  const [replaySpeed, setReplaySpeed] = useState<number>(1);
  const [replayGexSnap, setReplayGexSnap] = useState<{
    call_wall_nq: number | null;
    put_wall_nq: number | null;
    gamma_flip_nq: number | null;
    net_gex: number | null;
    net_dex: number | null;
    gex_levels_top: GexStrikeRow[];
    source_label: string;
    mode: string;
  } | null>(null);
  const replayGexCacheRef = useRef<
    Map<
      string,
      {
        call_wall_nq: number | null;
        put_wall_nq: number | null;
        gamma_flip_nq: number | null;
        net_gex: number | null;
        net_dex: number | null;
        gex_levels_top: GexStrikeRow[];
        source_label: string;
        mode: string;
      }
    >
  >(new Map());
  const replayDepthFramesRef = useRef<
    Array<{ t: number; mid: number; bids: { price: number; size: number }[]; asks: { price: number; size: number }[] }>
  >([]);
  const prevReplayBarIdxRef = useRef<number>(-1);

  // #6 Non-saving Replay Trading simulation state
  const [replayOrderQty, setReplayOrderQty] = useState<number>(1);
  const [replaySlPts, setReplaySlPts] = useState<number>(12);
  const [replayTpPts, setReplayTpPts] = useState<number>(24);
  const [replaySimPos, setReplaySimPos] = useState<ReplaySimPosition | null>(null);
  const [replaySimTrades, setReplaySimTrades] = useState<ReplaySimTrade[]>([]);
  const prevSimBarIdxRef = useRef<number>(-1);

  const replayPointMult = useMemo(() => {
    const up = baseDrawSym.toUpperCase();
    if (up === 'NQ') return 20;
    if (up === 'ES') return 50;
    if (up === 'GC') return 100;
    return 1;
  }, [baseDrawSym]);

  // Active candles factoring manual non-saving replay
  const activeCandles = useMemo(() => {
    if (!replayActive || candles.length === 0) return candles;
    const endIdx = Math.min(candles.length - 1, Math.max(0, replayBarIdx));
    return candles.slice(0, endIdx + 1);
  }, [candles, replayActive, replayBarIdx]);

  useEffect(() => {
    if (!replayActive) {
      setReplaySimPos(null);
      setReplaySimTrades([]);
      prevSimBarIdxRef.current = -1;
    }
  }, [replayActive]);

  useEffect(() => {
    if (!replayActive || isExternalBacktestChart) {
      prevSimBarIdxRef.current = replayBarIdx;
      return;
    }
    const prevIdx = prevSimBarIdxRef.current;
    prevSimBarIdxRef.current = replayBarIdx;
    if (!replaySimPos || prevIdx < 0 || replayBarIdx <= prevIdx) return;

    let pos: ReplaySimPosition | null = replaySimPos;
    const closedBatch: ReplaySimTrade[] = [];
    const maxCheck = Math.min(candles.length - 1, replayBarIdx);
    for (let i = prevIdx + 1; i <= maxCheck && pos; i++) {
      const b = candles[i];
      if (!b) continue;
      let exitPx: number | null = null;
      let reason: ReplaySimTrade['reason'] | null = null;
      if (pos.side === 'LONG') {
        if (pos.slPrice !== null && b.l <= pos.slPrice) {
          exitPx = pos.slPrice;
          reason = 'SL';
        } else if (pos.tpPrice !== null && b.h >= pos.tpPrice) {
          exitPx = pos.tpPrice;
          reason = 'TP';
        }
      } else {
        if (pos.slPrice !== null && b.h >= pos.slPrice) {
          exitPx = pos.slPrice;
          reason = 'SL';
        } else if (pos.tpPrice !== null && b.l <= pos.tpPrice) {
          exitPx = pos.tpPrice;
          reason = 'TP';
        }
      }
      if (exitPx !== null && reason) {
        const diff = pos.side === 'LONG' ? exitPx - pos.entryPrice : pos.entryPrice - exitPx;
        closedBatch.push({
          id: `rsim-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 5)}`,
          side: pos.side,
          qty: pos.qty,
          entryPrice: pos.entryPrice,
          exitPrice: exitPx,
          entryTime: pos.entryTime,
          exitTime: b.t,
          pnlDollars: diff * pos.qty * replayPointMult,
          reason,
        });
        pos = null;
      }
    }
    if (closedBatch.length > 0) {
      setReplaySimTrades((prev) => [...prev, ...closedBatch]);
      setReplaySimPos(null);
    }
  }, [replayActive, isExternalBacktestChart, replayBarIdx, candles, replaySimPos, replayPointMult]);

  const executeReplayOrder = useCallback(
    (side: 'LONG' | 'SHORT') => {
      if (!replayActive || isExternalBacktestChart) return;
      const bar = activeCandles[activeCandles.length - 1];
      if (!bar || !Number.isFinite(bar.c) || bar.c <= 0) return;
      const qty = Math.max(1, Math.min(50, Math.round(replayOrderQty || 1)));
      const slPts = Math.max(0, replaySlPts || 0);
      const tpPts = Math.max(0, replayTpPts || 0);

      if (replaySimPos && replaySimPos.side !== side) {
        const diff = replaySimPos.side === 'LONG' ? bar.c - replaySimPos.entryPrice : replaySimPos.entryPrice - bar.c;
        setReplaySimTrades((prev) => [
          ...prev,
          {
            id: `rsim-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
            side: replaySimPos.side,
            qty: replaySimPos.qty,
            entryPrice: replaySimPos.entryPrice,
            exitPrice: bar.c,
            entryTime: replaySimPos.entryTime,
            exitTime: bar.t,
            pnlDollars: diff * replaySimPos.qty * replayPointMult,
            reason: 'REVERSE',
          },
        ]);
      }

      const slPrice = slPts > 0 ? (side === 'LONG' ? bar.c - slPts : bar.c + slPts) : null;
      const tpPrice = tpPts > 0 ? (side === 'LONG' ? bar.c + tpPts : bar.c - tpPts) : null;
      setReplaySimPos({
        side,
        qty,
        entryPrice: bar.c,
        entryTime: bar.t,
        slPrice,
        tpPrice,
      });
    },
    [replayActive, isExternalBacktestChart, activeCandles, replayOrderQty, replaySlPts, replayTpPts, replaySimPos, replayPointMult],
  );

  const flattenReplayPos = useCallback(() => {
    if (!replayActive || isExternalBacktestChart || !replaySimPos) return;
    const bar = activeCandles[activeCandles.length - 1];
    if (!bar) return;
    const diff = replaySimPos.side === 'LONG' ? bar.c - replaySimPos.entryPrice : replaySimPos.entryPrice - bar.c;
    setReplaySimTrades((prev) => [
      ...prev,
      {
        id: `rsim-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
        side: replaySimPos.side,
        qty: replaySimPos.qty,
        entryPrice: replaySimPos.entryPrice,
        exitPrice: bar.c,
        entryTime: replaySimPos.entryTime,
        exitTime: bar.t,
        pnlDollars: diff * replaySimPos.qty * replayPointMult,
        reason: 'MANUAL',
      },
    ]);
    setReplaySimPos(null);
  }, [replayActive, isExternalBacktestChart, replaySimPos, activeCandles, replayPointMult]);

  const effectivePositionZones = useMemo<ChartPositionZone[]>(() => {
    if (!replayActive || isExternalBacktestChart || !replaySimPos) return positionZones;
    const curPx = activeCandles[activeCandles.length - 1]?.c || replaySimPos.entryPrice;
    const unrl =
      (replaySimPos.side === 'LONG' ? curPx - replaySimPos.entryPrice : replaySimPos.entryPrice - curPx) *
      replaySimPos.qty *
      replayPointMult;
    return [
      ...positionZones,
      {
        id: 'replay-sim-active',
        side: replaySimPos.side,
        entryPrice: replaySimPos.entryPrice,
        entryTime: replaySimPos.entryTime,
        slPrice: replaySimPos.slPrice,
        tpPrice: replaySimPos.tpPrice,
        qty: replaySimPos.qty,
        pointMultiplier: replayPointMult,
        unrealizedDollars: unrl,
      },
    ];
  }, [replayActive, isExternalBacktestChart, replaySimPos, positionZones, activeCandles, replayPointMult]);

  const effectiveTradeMarkers = useMemo<BacktestChartMarker[]>(() => {
    if (!replayActive || isExternalBacktestChart) return tradeMarkers;
    const simMarkers: BacktestChartMarker[] = [];
    for (const tr of replaySimTrades) {
      simMarkers.push({
        time: tr.entryTime,
        price: tr.entryPrice,
        side: tr.side === 'LONG' ? 'BUY' : 'SELL',
        label: `REPLAY ${tr.side} ${tr.qty}`,
        tradeId: tr.id,
      });
      simMarkers.push({
        time: tr.exitTime,
        price: tr.exitPrice,
        side: 'EXIT',
        label: `${tr.reason} ${tr.pnlDollars >= 0 ? '+' : ''}$${Math.round(tr.pnlDollars)}`,
        tradeId: tr.id,
      });
    }
    if (replaySimPos) {
      simMarkers.push({
        time: replaySimPos.entryTime,
        price: replaySimPos.entryPrice,
        side: replaySimPos.side === 'LONG' ? 'BUY' : 'SELL',
        label: `${replaySimPos.side} ${replaySimPos.qty}`,
      });
    }
    return [...tradeMarkers, ...simMarkers];
  }, [replayActive, isExternalBacktestChart, tradeMarkers, replaySimTrades, replaySimPos]);

  useEffect(() => {
    if (!replayActive || !replayPlaying || candles.length === 0) return;
    const intervalMs = Math.max(90, 1000 / replaySpeed);
    const timer = setInterval(() => {
      setReplayBarIdx((idx) => {
        if (idx >= candles.length - 1) {
          setReplayPlaying(false);
          return idx;
        }
        return idx + 1;
      });
    }, intervalMs);
    return () => clearInterval(timer);
  }, [replayActive, replayPlaying, replaySpeed, candles.length]);

  // Fetch recorded L2 depth frames once when Replay activates so historical depth replays natively when available
  useEffect(() => {
    if (!replayActive || isExternalBacktestChart || candles.length === 0) {
      if (!replayActive) replayDepthFramesRef.current = [];
      return;
    }
    let cancelled = false;
    const fromTs = candles[0].t;
    const toTs = candles[candles.length - 1].T || candles[candles.length - 1].t;
    fetch(`/api/orderflow/depth-history?symbol=${encodeURIComponent(baseDrawSym)}&from=${fromTs}&to=${toTs}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!cancelled && data && Array.isArray(data.frames)) {
          replayDepthFramesRef.current = data.frames;
        }
      })
      .catch(() => {
        // Fallback deterministic replay book handles missing L2 frames cleanly
      });
    return () => {
      cancelled = true;
    };
  }, [replayActive, isExternalBacktestChart, baseDrawSym, candles.length > 0 ? candles[0].t : 0]);

  // Sync GEX/DEX snapshot strictly to the active Replay candle timestamp (preferring hydrated historical frames for instant zero-lag replay)
  useEffect(() => {
    if (!replayActive || isExternalBacktestChart) {
      setReplayGexSnap(null);
      return;
    }
    const bar = activeCandles[activeCandles.length - 1];
    if (!bar) return;
    const barTs = bar.T || bar.t;

    // 1. Fast causal lookup in hydrated gexZoneFramesRef (live 1s, alpaca_5m, vault, eod_archive, deribit)
    const frames = gexZoneFramesRef.current;
    if (frames.length > 0) {
      let lo = 0;
      let hi = frames.length - 1;
      let matchIdx = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (frames[mid].t <= barTs) {
          matchIdx = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (matchIdx >= 0) {
        const f = frames[matchIdx];
        const ageMs = barTs - f.t;
        const isIntraday =
          f.feed === '15M' ||
          f.source === '1s' ||
          f.source === 'chain_refresh' ||
          f.source === 'candle_close' ||
          f.source === 'candle_mid' ||
          f.source === 'alpaca_5m' ||
          f.source === 'vault';
        const isFreshEnough = isIntraday ? ageMs <= 4 * 3_600_000 : ageMs <= 36 * 3_600_000;
        if (isFreshEnough && Array.isArray(f.strikes) && f.strikes.length > 0) {
          const modeStr =
            f.source === 'deribit'
              ? 'deribit_flow'
              : f.source === 'eod_archive'
                ? 'eod_archive'
                : 'vault_exact';
          const srcLbl =
            f.source === 'alpaca_5m'
              ? 'Alpaca 5m Intraday Options'
              : f.source === 'vault'
                ? 'Recorded Vault Snapshot'
                : f.source === 'deribit'
                  ? 'Deribit Historical Flow'
                  : f.source === 'eod_archive'
                    ? 'EOD Option Archive'
                    : 'Recorded Live Frame';
          setReplayGexSnap({
            call_wall_nq: f.call_wall_nq,
            put_wall_nq: f.put_wall_nq,
            gamma_flip_nq: f.gamma_flip_nq,
            net_gex: f.net_gex,
            net_dex: typeof f.net_dex === 'number' && Number.isFinite(f.net_dex) ? f.net_dex : null,
            gex_levels_top: f.strikes.map((st) => ({
              strike: st.s,
              nq_strike: st.s,
              gex: st.g,
              dex: st.d ?? 0,
              call_oi: 0,
              put_oi: 0,
              call_vol: 0,
              put_vol: 0,
            })),
            source_label: srcLbl,
            mode: modeStr,
          });
          return;
        }
      }
    }

    const bucketKey = `${baseDrawSym}:${Math.floor(bar.t / 300_000)}`;
    const cached = replayGexCacheRef.current.get(bucketKey);
    if (cached) {
      setReplayGexSnap(cached);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      fetch(`/api/gex/at?symbol=${encodeURIComponent(baseDrawSym)}&ts=${bar.t}&include_bsm=1`)
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          if (cancelled || !data) return;
          const snap = {
            call_wall_nq: typeof data.call_wall_nq === 'number' ? data.call_wall_nq : null,
            put_wall_nq: typeof data.put_wall_nq === 'number' ? data.put_wall_nq : null,
            gamma_flip_nq: typeof data.gamma_flip_nq === 'number' ? data.gamma_flip_nq : null,
            net_gex: typeof data.net_gex === 'number' ? data.net_gex : null,
            net_dex: typeof data.net_dex === 'number' ? data.net_dex : null,
            gex_levels_top: Array.isArray(data.gex_levels_top) ? (data.gex_levels_top as GexStrikeRow[]) : [],
            source_label: typeof data.source_label === 'string' ? data.source_label : 'Replay GEX',
            mode: typeof data.mode === 'string' ? data.mode : 'bsm',
          };
          replayGexCacheRef.current.set(bucketKey, snap);
          if (replayGexCacheRef.current.size > 160) {
            const firstKey = replayGexCacheRef.current.keys().next().value;
            if (firstKey) replayGexCacheRef.current.delete(firstKey);
          }
          setReplayGexSnap(snap);
        })
        .catch(() => {});
    }, replayPlaying ? 180 : 40);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [replayActive, replayPlaying, isExternalBacktestChart, activeCandles, baseDrawSym]);

  useEffect(() => {
    if (!gexVisible || !isExternalBacktestChart || gexHistoricDays <= 0) {
      setVaultHistoryDays([]);
      return;
    }
    let cancelled = false;
    const loadVault = () => {
      fetch(`/api/gex/vault-history?symbol=${encodeURIComponent(baseDrawSym)}&days=${gexHistoricDays}`)
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (cancelled || !data) return;
          setVaultHistoryMeta({
            total: Number(data.vault_total_snapshots || 0),
            earliestIso: typeof data.vault_earliest_iso === 'string' ? data.vault_earliest_iso : null,
          });
          setVaultHistoryDays(Array.isArray(data.recorded_days) ? data.recorded_days : []);
        })
        .catch(() => {});
    };
    loadVault();
    if (!marketOpen) {
      return () => {
        cancelled = true;
      };
    }
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      loadVault();
    }, 120_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [gexVisible, baseDrawSym, gexHistoricDays, marketOpen]);

  // When the 2-cloud butterfly is active, horizontal chart lines, axis flags & readouts sync strictly to those exact 2 clouds
  const hasButterflySync = Boolean(gexVisible && showGexDeltaCol && activeButterflyPair);
  const bfHasGexDaily = Boolean(activeButterflyPair?.includes('daily_gex'));
  const bfHasGex15m = Boolean(activeButterflyPair?.includes('15m_gex'));
  const bfHasDexDaily = Boolean(activeButterflyPair?.includes('daily_dex'));
  const bfHasDex15m = Boolean(activeButterflyPair?.includes('15m_dex'));
  const allowDailyFeed = hasButterflySync ? (bfHasGexDaily || bfHasDexDaily) : activeGexFeedMode !== 'delayed';
  const allow15mFeed = hasButterflySync ? (bfHasGex15m || bfHasDex15m) : activeGexFeedMode !== 'static';
  const effectiveGexDaily = gexVisible && (hasButterflySync ? bfHasGexDaily : showGexZones && allowDailyFeed && (activeGexFeedMode === 'static' || showGexDailyWalls));
  const effectiveGex15m = gexVisible && (hasButterflySync ? bfHasGex15m : showGexZones && allow15mFeed && (activeGexFeedMode === 'delayed' || showGex15mWalls));
  const effectiveDexDaily = gexVisible && (hasButterflySync ? bfHasDexDaily : showDexZones && allowDailyFeed && (activeGexFeedMode === 'static' || showDexDailyWalls));
  const effectiveDex15m = gexVisible && (hasButterflySync ? bfHasDex15m : showDexZones && allow15mFeed && (activeGexFeedMode === 'delayed' || showDex15mWalls));
  const effectiveShowGex = effectiveGexDaily || effectiveGex15m;
  const effectiveShowDex = effectiveDexDaily || effectiveDex15m;
  const effectiveDomActive = showDomCol && domCfg.enabled && domCfg.visible;
  const activeGexLegendMeta = useMemo(() => {
    if (!hasButterflySync || !activeButterflyPair) {
      const feedLabel = activeGexFeedMode === 'static' ? 'Daily' : activeGexFeedMode === 'both' ? 'Both' : '15m';
      return {
        shortLabel: `GEX/DEX(${feedLabel})`,
        subtitle: `${activeGexFeedMode === 'static' ? 'Static OI Daily' : activeGexFeedMode === 'both' ? 'Static + 15m · 1s' : '15m · 1s'} · ${(gexExpiry || 'all').toUpperCase()}`,
      };
    }
    const labels: string[] = [];
    if (activeButterflyPair[0] !== 'none') labels.push(getButterflyCloudMeta(activeButterflyPair[0]).shortLabel);
    if (activeButterflyPair[1] !== 'none') labels.push(getButterflyCloudMeta(activeButterflyPair[1]).shortLabel);
    if (activeButterflyPair[2] !== 'none') labels.push(getButterflyCloudMeta(activeButterflyPair[2]).shortLabel);
    if (labels.length === 0) {
      return {
        shortLabel: 'GEX/DEX(Empty)',
        subtitle: `Empty · ${(gexExpiry || 'all').toUpperCase()}`,
      };
    }
    const joined = labels.join(' + ');
    return {
      shortLabel: joined,
      subtitle: `${joined} · ${(gexExpiry || 'all').toUpperCase()}`,
    };
  }, [hasButterflySync, activeButterflyPair, activeGexFeedMode, gexExpiry]);

  // Clear stale hover tooltip whenever the active butterfly pair, symbol, or visibility changes
  useEffect(() => {
    setWingHover(null);
  }, [activeButterflyPair, baseDrawSym, gexVisible, showGexDeltaCol]);

  const [fixedVpRange, setFixedVpRange] = useState<FixedVpRange | null>(() => {
    if (cloudFixedVp && Number.isFinite(cloudFixedVp.t1) && Number.isFinite(cloudFixedVp.t2)) {
      return cloudFixedVp;
    }
    try {
      const raw = localStorage.getItem(`deepgex_fixed_vp_${baseDrawSym}`);
      if (raw) {
        const p = JSON.parse(raw) as FixedVpRange;
        if (p && Number.isFinite(p.t1) && Number.isFinite(p.t2)) return p;
      }
    } catch {
      // ignore storage errors
    }
    return null;
  });
  const [draftVpRange, setDraftVpRange] = useState<FixedVpRange | null>(null);
  const [hoveredVpEdge, setHoveredVpEdge] = useState<'left' | 'right' | null>(null);

  const [vpBins, setVpBins] = useState<number>(() => (typeof savedPrefs.vpBins === 'number' ? savedPrefs.vpBins : 84));
  const [vpVaPct, setVpVaPct] = useState<number>(() => (typeof savedPrefs.vpVaPct === 'number' ? savedPrefs.vpVaPct : 0.7));
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [paletteOpen, setPaletteOpen] = useState<boolean>(false);
  const [popoverCoords, setPopoverCoords] = useState<{
    indicators?: React.CSSProperties;
    drawings?: React.CSSProperties;
    palette?: React.CSSProperties;
  }>({});
  const [minuteClockMs, setMinuteClockMs] = useState<number>(() => Math.floor(Date.now() / 60_000) * 60_000);
  const [containerWidth, setContainerWidth] = useState<number>(1120);
  const [hoveredPriceLineId, setHoveredPriceLineId] = useState<string | null>(null);
  const [draggingLineOverride, setDraggingLineOverride] = useState<{ id: string; price: number } | null>(null);

  // Drawings Tool + Magnet Snap + Single-Click Object Inspector
  const [activeTool, setActiveTool] = useState<DrawingTool>('pan');
  const [magnetEnabled, setMagnetEnabled] = useState<boolean>(() => Boolean(savedPrefs.magnetEnabled));
  const [drawColor, setDrawColor] = useState<string>('#38bdf8');
  const [drawings, setDrawings] = useState<ChartDrawing[]>([]);
  const [draftDrawing, setDraftDrawing] = useState<ChartDrawing | null>(null);
  const [selectedObject, setSelectedObject] = useState<SelectedChartObject>(null);
  const selectedDrawingId = selectedObject?.kind === 'drawing' ? selectedObject.id : null;
  const [hoveredDrwCursor, setHoveredDrwCursor] = useState<'ns-resize' | 'ew-resize' | 'move' | null>(null);

  // Resting Order Book, Pull/Stack Diff, Spoof Detection & Compressed IDB Depth State
  const liveSpotRef = useRef<number>(liveSpot);
  liveSpotRef.current = replayActive ? activeCandles[activeCandles.length - 1]?.c || 0 : liveSpot;
  const domBookRef = useRef<{
    bids: Map<string, { price: number; size: number }>;
    asks: Map<string, { price: number; size: number }>;
  }>({ bids: new Map(), asks: new Map() });
  const domDiffMapRef = useRef<Map<string, number>>(new Map());
  const domLastLargeSeenRef = useRef<Map<string, { price: number; side: 'BID' | 'ASK'; size: number; atMs: number }>>(new Map());
  const spoofEventsRef = useRef<Array<{ id: string; price: number; side: 'BID' | 'ASK'; lostSize: number; atMs: number }>>([]);
  const sweptDomRef = useRef<Map<string, { atMs: number; prevSize: number }>>(new Map());
  const [domRedrawTick, setDomRedrawTick] = useState<number>(0);
  const [domBadgeCounts, setDomBadgeCounts] = useState<{ bids: number; asks: number }>({ bids: 0, asks: 0 });
  const liveDepthFramesRef = useRef<DepthHistoryFrame[]>([]);
  const compressedDepthRef = useRef<DepthHistoryFrame[]>([]);
  const lastLiveDepthCaptureRef = useRef<number>(0);
  const lastIdbDepthFlushRef = useRef<number>(0);
  const domSweepRafPendingRef = useRef<boolean>(false);
  const hoverCommitTimerRef = useRef<number | null>(null);
  const lastHoverCommitMsRef = useRef<number>(0);

  const lastCloudSyncKeyRef = useRef<string>('');
  const lastLiveDomBookSigRef = useRef<string>('');
  const lastSavedPrefsJsonRef = useRef<string>('');
  const lastLoadedCloudSymRef = useRef<string>('');

  const [dateInput, setDateInput] = useState<string>(() => formatDateTimeLocalValue(Date.now() - 3600_000, activeTz));

  useEffect(() => {
    try {
      const raw = localStorage.getItem(`deepgex_vp_snapshots_${baseDrawSym}`);
      setVpSnapshots(raw ? (JSON.parse(raw) as FixedVpSnapshot[]) : []);
    } catch {
      setVpSnapshots([]);
    }
  }, [baseDrawSym]);

  useEffect(() => {
    try {
      localStorage.setItem(`deepgex_vp_snapshots_${baseDrawSym}`, JSON.stringify(vpSnapshots));
    } catch {
      // ignore
    }
  }, [baseDrawSym, vpSnapshots]);

  useEffect(() => {
    try {
      localStorage.setItem('deepgex_drawing_templates_v1', JSON.stringify(drawingTemplates));
    } catch {
      // ignore
    }
  }, [drawingTemplates]);

  useEffect(() => {
    if (isExternalBacktestChart) return;
    let cancelled = false;
    loadCompressedDepthFrames(baseDrawSym)
      .then((frames) => {
        if (!cancelled && Array.isArray(frames) && frames.length > 0) {
          compressedDepthRef.current = frames;
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [baseDrawSym, isExternalBacktestChart]);

  useEffect(() => {
    return () => {
      if (hoverCommitTimerRef.current !== null) {
        window.clearTimeout(hoverCommitTimerRef.current);
        hoverCommitTimerRef.current = null;
      }
      if (dragRafRef.current !== null) {
        cancelAnimationFrame(dragRafRef.current);
        dragRafRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (cloudFixedVp && Number.isFinite(cloudFixedVp.t1) && Number.isFinite(cloudFixedVp.t2)) {
      setFixedVpRange((prev) =>
        prev && prev.t1 === cloudFixedVp.t1 && prev.t2 === cloudFixedVp.t2 ? prev : cloudFixedVp,
      );
      return;
    }
    try {
      const raw = localStorage.getItem(`deepgex_fixed_vp_${baseDrawSym}`);
      if (raw) {
        const p = JSON.parse(raw) as FixedVpRange;
        if (p && Number.isFinite(p.t1) && Number.isFinite(p.t2)) {
          setFixedVpRange((prev) => (prev && prev.t1 === p.t1 && prev.t2 === p.t2 ? prev : p));
        } else {
          setFixedVpRange((prev) => (prev === null ? prev : null));
        }
      } else {
        setFixedVpRange((prev) => (prev === null ? prev : null));
      }
    } catch {
      setFixedVpRange((prev) => (prev === null ? prev : null));
    }
    setDraftVpRange((prev) => (prev === null ? prev : null));
  }, [baseDrawSym, cloudFixedVp]);

  useEffect(() => {
    try {
      if (fixedVpRange) {
        localStorage.setItem(`deepgex_fixed_vp_${baseDrawSym}`, JSON.stringify(fixedVpRange));
      } else {
        localStorage.removeItem(`deepgex_fixed_vp_${baseDrawSym}`);
      }
    } catch {
      // ignore storage errors
    }
  }, [baseDrawSym, fixedVpRange]);

  useEffect(() => {
    try {
      localStorage.setItem('deepgex_candle_colorway', candleColorway);
    } catch {
      // ignore quota errors
    }
  }, [candleColorway]);

  useEffect(() => {
    const nextPrefs: Record<string, unknown> = {
      timezone: activeTz,
      chartTheme,
      ...(defaultColorway ? {} : { candleColorway }),
      magnetEnabled,
      styleCfg,
      showGexDeltaCol,
      showDomCol,
      domCfg,
      showTpoCol,
      showLeftVp,
      showCvdPane,
      rsiCfg,
      vwapCfg,
      hvnCfg,
      anchoredVpCfg,
      compositeVpCfg,
      simpleTpoCfg,
      deltaFlipCfg,
      poorHlCfg,
      orbCfg,
      gexTrailCfg,
      gexDisplayMode,
      gexLevelFilter,
      gexHistoricDays,
      sessionLevelsCfg,
      showFootprint: effectiveShowFootprint,
      exactTicksOnly,
      showGexLevelLines,
      showWallLines,
      showGexZones,
      showDexZones,
      showGex15mWalls,
      showGexDailyWalls,
      showHistoricDailyGex: gexHistoricDays > 0,
      showDex15mWalls,
      showDexDailyWalls,
      bubblesCfg,
      vpBins,
      vpVaPct,
    };
    const json = JSON.stringify(nextPrefs);
    if (!prefsMountedRef.current) {
      prefsMountedRef.current = true;
      lastSavedPrefsJsonRef.current = json;
      return;
    }
    if (lastSavedPrefsJsonRef.current === json) return;
    lastSavedPrefsJsonRef.current = json;
    try {
      localStorage.setItem('deepgex_chart_prefs_v1', json);
    } catch {
      // ignore quota errors
    }
    onCloudPrefsChangeRef.current?.(nextPrefs);
  }, [
    activeTz,
    chartTheme,
    candleColorway,
    defaultColorway,
    magnetEnabled,
    styleCfg,
    showGexDeltaCol,
    showDomCol,
    domCfg,
    showTpoCol,
    showLeftVp,
    showCvdPane,
    rsiCfg,
    vwapCfg,
    hvnCfg,
    anchoredVpCfg,
    compositeVpCfg,
    simpleTpoCfg,
    deltaFlipCfg,
    poorHlCfg,
    orbCfg,
    gexTrailCfg,
    gexDisplayMode,
    gexLevelFilter,
    gexHistoricDays,
    sessionLevelsCfg,
    effectiveShowFootprint,
    exactTicksOnly,
    showGexLevelLines,
    showWallLines,
    showGexZones,
    showDexZones,
    showGex15mWalls,
    showGexDailyWalls,
    showDex15mWalls,
    showDexDailyWalls,
    bubblesCfg,
    vpBins,
    vpVaPct,
  ]);

  useEffect(() => {
    const onResize = () => setViewportH(window.innerHeight);
    const onFsChange = () => {
      if (!document.fullscreenElement) {
        // leave CSS fullscreen controllable independently, only sync if native fullscreen exited
      }
    };
    window.addEventListener('resize', onResize);
    document.addEventListener('fullscreenchange', onFsChange);
    return () => {
      window.removeEventListener('resize', onResize);
      document.removeEventListener('fullscreenchange', onFsChange);
    };
  }, []);

  const toggleFullscreen = useCallback(async () => {
    const next = !isFullscreen;
    setIsFullscreen(next);
    try {
      if (next && wrapperRef.current?.requestFullscreen) {
        await wrapperRef.current.requestFullscreen();
      } else if (!next && document.fullscreenElement && document.exitFullscreen) {
        await document.exitFullscreen();
      }
    } catch {
      // CSS fixed-viewport fallback handles sandboxed iframes cleanly
    }
  }, [isFullscreen]);

  const canvasTotalH = isFullscreen ? Math.max(520, viewportH - 118) : (canvasHeightOverride ?? CANVAS_TOTAL_H);

  const [hoverInfo, setHoverInfo] = useState<{
    candle: OrderflowCandle | null;
    level: OrderflowCandleLevel | null;
    priceAtCursor: number;
    colZone: 'plot' | 'axis' | 'gex' | 'dex' | 'dom' | 'vp' | 'of_delta' | 'tpo';
    zoneStatus?: {
      inside: boolean;
      label: string;
      kind: 'CW' | 'PW' | 'FLIP' | 'GEX' | 'DEX';
      strike: number;
      low: number;
      high: number;
      distPts: number;
    } | null;
    colMetrics?: {
      gexVal: number | null;
      deltaVal: number | null;
      ofDeltaVal: number | null;
      gexConf: number | null;
      dexConf: number | null;
      gexStatus: GexLevelStatus | null;
      vpVol: number;
      vpSharePct: number;
      tpoCount: number;
      domBid: number;
      domAsk: number;
    };
  } | null>(null);

  const panBarsRef = useRef<number>(panBars);
  panBarsRef.current = panBars;
  const autoFitYRef = useRef<boolean>(autoFitY);
  autoFitYRef.current = autoFitY;
  const candleLimitRef = useRef<number>(candleLimit);
  candleLimitRef.current = candleLimit;
  const candlesLenRef = useRef<number>(activeCandles.length);
  candlesLenRef.current = activeCandles.length;
  const lastOlderFetchAtRef = useRef<number>(0);
  const lastPanFootprintAtRef = useRef<number>(0);
  const attemptedPanEndRef = useRef<Set<number>>(new Set());

  const dragStateRef = useRef<{
    mode:
      | 'none'
      | 'pan_plot'
      | 'scale_y'
      | 'drag_price_line'
      | 'drag_vp_left'
      | 'drag_vp_right'
      | 'drag_drw_tp'
      | 'drag_drw_sl'
      | 'drag_drw_entry'
      | 'drag_drw_width'
      | 'drag_drw_p1'
      | 'drag_drw_p2'
      | 'drag_drw_move';
    startX: number;
    startY: number;
    startPanBars: number;
    startYCenter: number;
    startYSpan: number;
    plotW: number;
    plotH: number;
    moved: boolean;
    dragLine?: ChartPriceLine | null;
    startVpRange?: FixedVpRange | null;
    dragDrwId?: string;
    startDrw?: ChartDrawing | null;
  }>({
    mode: 'none',
    startX: 0,
    startY: 0,
    startPanBars: 0,
    startYCenter: 0,
    startYSpan: 1,
    plotW: 800,
    plotH: 540,
    moved: false,
    dragLine: null,
    startVpRange: null,
    dragDrwId: undefined,
    startDrw: null,
  });

  useEffect(() => {
    if (cloudDrawings !== undefined) {
      const cloudSig = `${baseDrawSym}:${cloudDrawings.map((d) => `${d.id}:${d.color}:${d.t1}:${d.p1}:${d.t2 ?? ''}:${d.p2 ?? ''}:${d.p3 ?? ''}`).join('|')}`;
      const localSig = `${baseDrawSym}:${drawings.map((d) => `${d.id}:${d.color}:${d.t1}:${d.p1}:${d.t2 ?? ''}:${d.p2 ?? ''}:${d.p3 ?? ''}`).join('|')}`;
      if (lastLoadedCloudSymRef.current !== cloudSig) {
        lastLoadedCloudSymRef.current = cloudSig;
        if (cloudSig !== localSig) {
          setDrawings(cloudDrawings);
          setDraftDrawing(null);
          setSelectedObject(null);
        }
      }
      return;
    }
    try {
      const raw =
        localStorage.getItem(`deepgex_drawings_${baseDrawSym}`) ||
        localStorage.getItem(`deepgex_drawings_${symbol}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) setDrawings(parsed);
        else setDrawings([]);
      } else {
        setDrawings([]);
      }
    } catch {
      setDrawings([]);
    }
    setDraftDrawing(null);
    setSelectedObject(null);
  }, [baseDrawSym, symbol, cloudDrawings]);

  useEffect(() => {
    try {
      localStorage.setItem(`deepgex_drawings_${baseDrawSym}`, JSON.stringify(drawings));
    } catch {
      // ignore storage quota errors
    }
    const syncKey = `${baseDrawSym}:${drawings.length}:${fixedVpRange?.t1 ?? ''}:${fixedVpRange?.t2 ?? ''}:${drawings.map((d) => `${d.id}:${d.color}:${d.t1}:${d.p1}:${d.t2 ?? ''}:${d.p2 ?? ''}:${d.p3 ?? ''}`).join(',')}`;
    if (onCloudChartStateChangeRef.current && lastCloudSyncKeyRef.current !== syncKey) {
      lastCloudSyncKeyRef.current = syncKey;
      onCloudChartStateChangeRef.current(baseDrawSym, drawings, fixedVpRange);
    }
  }, [baseDrawSym, drawings, fixedVpRange]);

  useEffect(() => {
    setPanBars(0);
    setAutoFitY(true);
    setYCenterOverride(null);
    setYSpanOverride(null);
    attemptedPanEndRef.current.clear();
    lastOlderFetchAtRef.current = 0;
    lastPanFootprintAtRef.current = 0;
  }, [symbol, timeframe]);

  const prevCandlesLenRef = useRef<number>(candles.length);

  useEffect(() => {
    const prevLen = prevCandlesLenRef.current;
    prevCandlesLenRef.current = candles.length;
    if (preservePanOnEndTsChange && candles.length > prevLen && panBarsRef.current !== 0) {
      setPanBars((p) => p + (candles.length - prevLen));
    }
  }, [candles.length, preservePanOnEndTsChange]);

  useEffect(() => {
    if (endTs) {
      const d = new Date(endTs);
      if (!Number.isNaN(d.getTime())) {
        const nextDateStr = formatDateTimeLocalValue(endTs, activeTz);
        setDateInput((prev) => (prev === nextDateStr ? prev : nextDateStr));
      }
      if (!preservePanOnEndTsChange) {
        setPanBars((prev) => (prev === 0 ? prev : 0));
      }
    }
  }, [endTs, preservePanOnEndTsChange, activeTz]);

  useLayoutEffect(() => {
    if (!settingsOpen && !paletteOpen && !drawingsDropdownOpen) return;
    const clampBox = (anchorEl: HTMLElement | null, prefW: number, prefMaxH: number): React.CSSProperties => {
      if (typeof window === 'undefined') return { width: prefW, maxHeight: prefMaxH };
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const pad = 12;
      const width = Math.min(prefW, Math.max(220, vw - pad * 2));
      if (!anchorEl) {
        return {
          position: 'fixed',
          left: Math.max(pad, Math.round((vw - width) / 2)),
          top: 64,
          width: Math.round(width),
          maxHeight: Math.min(prefMaxH, Math.max(220, vh - 80)),
        };
      }
      const rect = anchorEl.getBoundingClientRect();
      let left = rect.right - width;
      if (left < pad) left = Math.max(pad, rect.left);
      left = Math.max(pad, Math.min(vw - width - pad, left));

      const spaceBelow = vh - rect.bottom - pad - 6;
      const spaceAbove = rect.top - pad - 6;
      if (spaceBelow >= 280 || spaceBelow >= spaceAbove) {
        const top = Math.max(pad, Math.round(rect.bottom + 6));
        const maxHeight = Math.max(200, Math.min(prefMaxH, vh - top - pad));
        return { position: 'fixed', left: Math.round(left), top, width: Math.round(width), maxHeight };
      }
      const bottom = Math.max(pad, Math.round(vh - rect.top + 6));
      const maxHeight = Math.max(200, Math.min(prefMaxH, vh - bottom - pad));
      return { position: 'fixed', left: Math.round(left), bottom, width: Math.round(width), maxHeight };
    };

    const boxSame = (a?: React.CSSProperties, b?: React.CSSProperties) =>
      (!a && !b) ||
      Boolean(
        a &&
          b &&
          a.left === b.left &&
          a.top === b.top &&
          a.bottom === b.bottom &&
          a.width === b.width &&
          a.maxHeight === b.maxHeight,
      );

    const syncCoords = (ev?: Event) => {
      if (ev && ev.type === 'scroll' && ev.target instanceof Node) {
        if (
          settingsRef.current?.contains(ev.target) ||
          paletteRef.current?.contains(ev.target) ||
          drawingsDropdownRef.current?.contains(ev.target)
        ) {
          return;
        }
      }
      const nextInd = settingsOpen
        ? clampBox(settingsRef.current, 410, Math.round((window.innerHeight || 800) * 0.78))
        : undefined;
      const nextDrw = drawingsDropdownOpen
        ? clampBox(drawingsDropdownRef.current, 236, Math.round((window.innerHeight || 800) * 0.78))
        : undefined;
      const nextPal = paletteOpen
        ? clampBox(paletteRef.current, 264, Math.round((window.innerHeight || 800) * 0.72))
        : undefined;

      setPopoverCoords((prev) => {
        if (boxSame(prev.indicators, nextInd) && boxSame(prev.drawings, nextDrw) && boxSame(prev.palette, nextPal)) {
          return prev;
        }
        return { indicators: nextInd, drawings: nextDrw, palette: nextPal };
      });
    };
    syncCoords();
    window.addEventListener('resize', syncCoords);
    window.addEventListener('scroll', syncCoords, true);
    return () => {
      window.removeEventListener('resize', syncCoords);
      window.removeEventListener('scroll', syncCoords, true);
    };
  }, [settingsOpen, paletteOpen, drawingsDropdownOpen, isFullscreen, containerWidth]);

  useEffect(() => {
    if (!settingsOpen && !paletteOpen && !drawingsDropdownOpen) return;
    const onDocDown = (ev: MouseEvent) => {
      if (settingsRef.current && !settingsRef.current.contains(ev.target as Node)) setSettingsOpen(false);
      if (paletteRef.current && !paletteRef.current.contains(ev.target as Node)) setPaletteOpen(false);
      if (drawingsDropdownRef.current && !drawingsDropdownRef.current.contains(ev.target as Node)) setDrawingsDropdownOpen(false);
    };
    document.addEventListener('mousedown', onDocDown);
    return () => document.removeEventListener('mousedown', onDocDown);
  }, [settingsOpen, paletteOpen, drawingsDropdownOpen]);

  const isReplayDomMode =
    (replayActive || isExternalBacktestChart) &&
    domBids.length === 0 &&
    domAsks.length === 0;

  // Synchronize incoming L2 book safely in useEffect & capture local heatmap fallback frames
  useEffect(() => {
    if (isReplayDomMode) return;
    const nowMs = Date.now();
    const curSpot = liveSpotRef.current;
    const nextBids = new Map<string, { price: number; size: number }>();
    const nextAsks = new Map<string, { price: number; size: number }>();

    for (const b of domBids) {
      if (!Number.isFinite(b.price) || !Number.isFinite(b.size) || b.size <= 0) continue;
      if (curSpot > 0 && b.price >= curSpot - 1e-6) continue;
      const key = `B:${Math.round(b.price * 10000)}`;
      const swept = sweptDomRef.current.get(key);
      if (swept && nowMs - swept.atMs < 350 && Math.abs(b.size - swept.prevSize) <= 0.01) {
        continue;
      }
      if (swept && Math.abs(b.size - swept.prevSize) > 0.01) {
        sweptDomRef.current.delete(key);
      }
      const existing = nextBids.get(key);
      if (existing) existing.size += b.size;
      else nextBids.set(key, { price: b.price, size: b.size });
    }

    for (const a of domAsks) {
      if (!Number.isFinite(a.price) || !Number.isFinite(a.size) || a.size <= 0) continue;
      if (curSpot > 0 && a.price <= curSpot + 1e-6) continue;
      const key = `A:${Math.round(a.price * 10000)}`;
      const swept = sweptDomRef.current.get(key);
      if (swept && nowMs - swept.atMs < 350 && Math.abs(a.size - swept.prevSize) <= 0.01) {
        continue;
      }
      if (swept && Math.abs(a.size - swept.prevSize) > 0.01) {
        sweptDomRef.current.delete(key);
      }
      const existing = nextAsks.get(key);
      if (existing) existing.size += a.size;
      else nextAsks.set(key, { price: a.price, size: a.size });
    }

    const bookSigParts: string[] = [];
    for (const [k, v] of nextBids) bookSigParts.push(`${k}:${v.size}`);
    for (const [k, v] of nextAsks) bookSigParts.push(`${k}:${v.size}`);
    const bookSig = bookSigParts.join('|');
    if (bookSig === lastLiveDomBookSigRef.current) return;
    lastLiveDomBookSigRef.current = bookSig;

    // #21 Pull / Stack delta tracking
    const nextDiff = new Map<string, number>();
    if (domCfg.showPullStack) {
      for (const [k, v] of nextBids) {
        const prevSz = domBookRef.current.bids.get(k)?.size ?? 0;
        const d = v.size - prevSz;
        if (Math.abs(d) >= 0.5) nextDiff.set(k, d);
      }
      for (const [k, v] of nextAsks) {
        const prevSz = domBookRef.current.asks.get(k)?.size ?? 0;
        const d = v.size - prevSz;
        if (Math.abs(d) >= 0.5) nextDiff.set(k, d);
      }
    }
    domDiffMapRef.current = nextDiff;
    spoofEventsRef.current = [];

    domBookRef.current.bids = nextBids;
    domBookRef.current.asks = nextAsks;
    if ((nextBids.size > 0 || nextAsks.size > 0) && nowMs - lastLiveDepthCaptureRef.current >= 750) {
      lastLiveDepthCaptureRef.current = nowMs;
      liveDepthFramesRef.current.push({
        t: nowMs,
        mid: curSpot,
        bids: Array.from(nextBids.values()),
        asks: Array.from(nextAsks.values()),
      });
      if (liveDepthFramesRef.current.length > 480) {
        liveDepthFramesRef.current.splice(0, liveDepthFramesRef.current.length - 480);
      }
      if (!isExternalBacktestChart && nowMs - lastIdbDepthFlushRef.current >= 25_000 && liveDepthFramesRef.current.length >= 6) {
        lastIdbDepthFlushRef.current = nowMs;
        void saveCompressedDepthFrames(baseDrawSym, liveDepthFramesRef.current.slice(-120)).catch(() => {});
      }
    }
    setDomBadgeCounts((prev) =>
      prev.bids === nextBids.size && prev.asks === nextAsks.size ? prev : { bids: nextBids.size, asks: nextAsks.size },
    );
    setDomRedrawTick((v) => (v + 1) & 0xffffff);
  }, [domBids, domAsks, isReplayDomMode, isExternalBacktestChart, domCfg.showPullStack, baseDrawSym]);

  // Throttled 180ms Resting Order Sweep Loop (skips hidden tabs & closed markets, throttles UI badge updates)
  useEffect(() => {
    if (!autoRefresh || !marketOpen || replayActive || !effectiveDomActive || isExternalBacktestChart) return;
    let lastBadgeSyncMs = 0;
    let lastRedrawMs = 0;
    const sweepTimer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      const curSpot = liveSpotRef.current;
      if (!Number.isFinite(curSpot) || curSpot <= 0) return;
      const nowMs = Date.now();
      let changed = false;

      for (const [k, lvl] of domBookRef.current.bids.entries()) {
        if (lvl.price >= curSpot - 1e-6) {
          sweptDomRef.current.set(k, { atMs: nowMs, prevSize: lvl.size });
          domBookRef.current.bids.delete(k);
          changed = true;
        }
      }
      for (const [k, lvl] of domBookRef.current.asks.entries()) {
        if (lvl.price <= curSpot + 1e-6) {
          sweptDomRef.current.set(k, { atMs: nowMs, prevSize: lvl.size });
          domBookRef.current.asks.delete(k);
          changed = true;
        }
      }
      if (sweptDomRef.current.size > 240) {
        for (const [sk, sv] of sweptDomRef.current.entries()) {
          if (nowMs - sv.atMs > 1500) sweptDomRef.current.delete(sk);
        }
      }
      if (changed && !domSweepRafPendingRef.current && nowMs - lastRedrawMs >= 200) {
        lastRedrawMs = nowMs;
        domSweepRafPendingRef.current = true;
        requestAnimationFrame(() => {
          domSweepRafPendingRef.current = false;
          setDomRedrawTick((v) => (v + 1) & 0xffffff);
          const nowSync = Date.now();
          if (nowSync - lastBadgeSyncMs >= 400) {
            lastBadgeSyncMs = nowSync;
            setDomBadgeCounts({
              bids: domBookRef.current.bids.size,
              asks: domBookRef.current.asks.size,
            });
          }
        });
      }
    }, 180);
    return () => window.clearInterval(sweepTimer);
  }, [autoRefresh, marketOpen, replayActive, effectiveDomActive, isExternalBacktestChart]);

  // Time-Synced Replay & Backtester Resting DOM Builder + Sweep Simulator
  useEffect(() => {
    if (!isReplayDomMode) {
      prevReplayBarIdxRef.current = -1;
      return;
    }
    const bar = activeCandles[activeCandles.length - 1];
    if (!bar) return;

    const curAbsIdx = replayActive ? replayBarIdx : activeCandles.length - 1;
    const prevIdx = prevReplayBarIdxRef.current;
    prevReplayBarIdxRef.current = curAbsIdx;
    const curSpot = bar.c;
    const prevBar =
      prevIdx >= 0 && curAbsIdx > prevIdx
        ? replayActive
          ? candles[prevIdx]
          : activeCandles[Math.max(0, activeCandles.length - 2)]
        : null;

    if (prevBar) {
      const loSweep = Math.min(prevBar.c, bar.l);
      const hiSweep = Math.max(prevBar.c, bar.h);
      const nowMs = Date.now();
      for (const [k, lvl] of domBookRef.current.bids.entries()) {
        if (lvl.price >= loSweep - 1e-6 || lvl.price >= curSpot - 1e-6) {
          sweptDomRef.current.set(k, { atMs: nowMs, prevSize: lvl.size });
          domBookRef.current.bids.delete(k);
        }
      }
      for (const [k, lvl] of domBookRef.current.asks.entries()) {
        if (lvl.price <= hiSweep + 1e-6 || lvl.price <= curSpot + 1e-6) {
          sweptDomRef.current.set(k, { atMs: nowMs, prevSize: lvl.size });
          domBookRef.current.asks.delete(k);
        }
      }
    }

    const frames = replayDepthFramesRef.current;
    let matchedFrame: (typeof frames)[number] | null = null;
    if (frames.length > 0) {
      let bestDiff = 15_000;
      for (const fr of frames) {
        const diff = Math.abs(fr.t - bar.t);
        if (diff <= bestDiff) {
          bestDiff = diff;
          matchedFrame = fr;
        }
      }
    }

    const nextBids = new Map<string, { price: number; size: number }>();
    const nextAsks = new Map<string, { price: number; size: number }>();

    if (matchedFrame) {
      for (const b of matchedFrame.bids) {
        if (b.price < curSpot - 1e-6 && b.size > 0) {
          nextBids.set(`B:${Math.round(b.price * 10000)}`, { price: b.price, size: b.size });
        }
      }
      for (const a of matchedFrame.asks) {
        if (a.price > curSpot + 1e-6 && a.size > 0) {
          nextAsks.set(`A:${Math.round(a.price * 10000)}`, { price: a.price, size: a.size });
        }
      }
    } else {
      // Span resting Bid/Ask ladder across the full visible price corridor (not compressed into a few ticks)
      const tailSlice = activeCandles.slice(-Math.min(activeCandles.length, candleLimit));
      let visMin = bar.l;
      let visMax = bar.h;
      for (const c of tailSlice) {
        if (c.l < visMin) visMin = c.l;
        if (c.h > visMax) visMax = c.h;
      }
      const visSpan = Math.max(visMax - visMin, Math.max(bar.h - bar.l, curSpot * 0.008));
      const baseTick = curSpot >= 5000 ? 1 : curSpot >= 500 ? 0.5 : curSpot >= 50 ? 0.1 : 0.05;
      const step = Math.max(baseTick, Number(((visSpan * 0.72) / 38).toFixed(curSpot >= 50 ? 2 : 4)));
      const anchor = Math.round(curSpot / step) * step;
      const avgVol = Math.max(12, (bar.v / getUnitDivisor(bar)) / Math.max(bar.levels.length, 6));

      const wallSourceRows = replayGexSnap?.gex_levels_top?.length ? replayGexSnap.gex_levels_top : gexLevels;
      const gexStrikes = new Map<number, number>();
      for (const r of wallSourceRows) {
        gexStrikes.set(Math.round(r.nq_strike / step) * step, Math.abs(r.gex) + Math.abs(r.dex) * 0.25);
      }
      // Also anchor liquidity to recent candle POCs
      const pocStrikes = new Set<number>();
      for (const c of tailSlice.slice(-16)) {
        if (Number.isFinite(c.pocPrice)) {
          pocStrikes.add(Math.round(c.pocPrice / step) * step);
        }
      }
      const maxStrikeMag = Math.max(1, ...Array.from(gexStrikes.values()));
      const hashFloat = (p: number, salt: number) => {
        const x = Math.sin(p * 12.9898 + (bar.t / 1000) * 0.007 + salt * 78.233) * 43758.5453;
        return x - Math.floor(x);
      };

      for (let lvl = 1; lvl <= 42; lvl++) {
        const bp = Number((anchor - lvl * step).toFixed(4));
        const ap = Number((anchor + lvl * step).toFixed(4));
        if (bp < curSpot - baseTick * 0.5) {
          const snappedKey = Math.round(bp / step) * step;
          const gWeight = gexStrikes.get(snappedKey) || 0;
          const isPoc = pocStrikes.has(snappedKey);
          const isRound = Math.abs(bp % (baseTick * 25)) < step * 0.55;
          const h = hashFloat(bp, 1);
          const baseSz = Math.max(6, Math.round((10 + h * 42) * (lvl <= 8 ? 1.3 : 0.92)));
          const wallBonus =
            gWeight > 0
              ? Math.round((gWeight / maxStrikeMag) * Math.max(70, avgVol * 1.45))
              : isPoc
                ? Math.round(48 + h * 68)
                : isRound && h > 0.35
                  ? Math.round(52 + h * 72)
                  : 0;
          nextBids.set(`B:${Math.round(bp * 10000)}`, { price: bp, size: baseSz + wallBonus });
        }
        if (ap > curSpot + baseTick * 0.5) {
          const snappedKey = Math.round(ap / step) * step;
          const gWeight = gexStrikes.get(snappedKey) || 0;
          const isPoc = pocStrikes.has(snappedKey);
          const isRound = Math.abs(ap % (baseTick * 25)) < step * 0.55;
          const h = hashFloat(ap, 2);
          const baseSz = Math.max(6, Math.round((10 + h * 42) * (lvl <= 8 ? 1.3 : 0.92)));
          const wallBonus =
            gWeight > 0
              ? Math.round((gWeight / maxStrikeMag) * Math.max(70, avgVol * 1.45))
              : isPoc
                ? Math.round(48 + h * 68)
                : isRound && h > 0.35
                  ? Math.round(52 + h * 72)
                  : 0;
          nextAsks.set(`A:${Math.round(ap * 10000)}`, { price: ap, size: baseSz + wallBonus });
        }
      }
      // Always stamp explicit large GEX/DEX wall strikes within visible range as resting limit levels
      for (const r of wallSourceRows.slice(0, 14)) {
        if (!Number.isFinite(r.nq_strike)) continue;
        const wallSz = Math.max(domCfg.labelMinSize + 20, Math.round(80 + (Math.abs(r.gex) / maxStrikeMag) * 180));
        if (r.nq_strike < curSpot - baseTick) {
          nextBids.set(`B:${Math.round(r.nq_strike * 10000)}`, { price: r.nq_strike, size: wallSz });
        } else if (r.nq_strike > curSpot + baseTick) {
          nextAsks.set(`A:${Math.round(r.nq_strike * 10000)}`, { price: r.nq_strike, size: wallSz });
        }
      }
    }

    domBookRef.current.bids = nextBids;
    domBookRef.current.asks = nextAsks;
    setDomBadgeCounts((prev) =>
      prev.bids === nextBids.size && prev.asks === nextAsks.size ? prev : { bids: nextBids.size, asks: nextAsks.size },
    );
    setDomRedrawTick((v) => (v + 1) & 0xffffff);
  }, [isReplayDomMode, replayActive, replayBarIdx, endTs, activeCandles, candles, candleLimit, replayGexSnap, gexLevels, domCfg.labelMinSize]);

  // Lightweight 1s crosshair countdown heartbeat + 1-minute ET session rollover check (paused when market is closed)
  useEffect(() => {
    if (!autoRefresh || !marketOpen || endTs !== null) return;
    const secTimer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      const now = Date.now();
      const curMin = Math.floor(now / 60_000) * 60_000;
      setMinuteClockMs((prev) => (prev === curMin ? prev : curMin));
      if (showCountdownRef.current) {
        paintCrosshairOverlayRef.current();
      }
    }, 1000);
    return () => {
      window.clearInterval(secTimer);
    };
  }, [autoRefresh, marketOpen, endTs]);

  const liveGexContext = useMemo(() => {
    const isLive = autoRefresh && endTs === null && !replayActive;
    const candleTailTs = activeCandles[activeCandles.length - 1]?.t || 0;
    const effectiveRefMs = replayActive
      ? (candleTailTs || minuteClockMs)
      : endTs !== null
        ? (candleTailTs || endTs)
        : isLive
          ? Math.max(minuteClockMs, candleTailTs)
          : (candleTailTs || lastUpdatedMs || minuteClockMs);
    const curSpot = (!replayActive && liveSpot > 0) ? liveSpot : activeCandles[activeCandles.length - 1]?.c || 0;

    const useReplayGex = Boolean(replayActive && !isExternalBacktestChart && replayGexSnap);
    const effSourceRows = useReplayGex && replayGexSnap ? replayGexSnap.gex_levels_top : gexLevels;
    const effCwInput = useReplayGex && replayGexSnap ? replayGexSnap.call_wall_nq : callWallNq;
    const effPwInput = useReplayGex && replayGexSnap ? replayGexSnap.put_wall_nq : putWallNq;
    const effFlipInput = useReplayGex && replayGexSnap ? replayGexSnap.gamma_flip_nq : gammaFlipNq;
    const effNetGexInput = useReplayGex && replayGexSnap ? replayGexSnap.net_gex : netGex;
    const effNetDexInput = useReplayGex && replayGexSnap ? replayGexSnap.net_dex : netDex;
    const effStaticBaseline: PremarketStaticBaseline | null = useReplayGex && replayGexSnap
      ? {
          et_session_date: new Date(candleTailTs || Date.now()).toISOString().slice(0, 10),
          captured_at_iso: new Date(candleTailTs || Date.now()).toISOString(),
          captured_at_ms: candleTailTs,
          captured_phase: 'INTRADAY_ANCHOR',
          spot_at_capture: curSpot,
          net_gex: replayGexSnap.net_gex ?? 0,
          net_dex: replayGexSnap.net_dex ?? 0,
          call_wall_underlying: replayGexSnap.call_wall_nq,
          put_wall_underlying: replayGexSnap.put_wall_nq,
          gamma_flip_underlying: replayGexSnap.gamma_flip_nq,
          call_wall_nq: replayGexSnap.call_wall_nq,
          put_wall_nq: replayGexSnap.put_wall_nq,
          gamma_flip_nq: replayGexSnap.gamma_flip_nq,
          gex_key_levels: [],
          gex_levels_top: replayGexSnap.gex_levels_top,
          gex_surface: [],
        }
      : premarketStatic;

    const activeView = resolveActiveGexView(
      {
        dealer_exposure: {
          call_wall_nq: effCwInput,
          put_wall_nq: effPwInput,
          gamma_flip_nq: effFlipInput,
          net_gex: effNetGexInput ?? 0,
          net_dex: effNetDexInput ?? 0,
        },
        gex_key_levels: useReplayGex ? [] : gexKeyLevels,
        gex_levels_top: effSourceRows,
        gex_surface: [],
        premarket_static: effStaticBaseline,
      },
      activeGexFeedMode,
    );

    const activeRows = activeView.gexLevelsTop;
    const sumGex = activeRows.reduce((s, r) => s + r.gex, 0);
    const sumDex = activeRows.reduce((s, r) => s + r.dex, 0);
    const effectiveNetGex =
      activeView.netGex !== null && Number.isFinite(activeView.netGex)
        ? activeView.netGex
        : activeRows.length > 0
          ? sumGex
          : null;
    const effectiveNetDex =
      activeView.netDex !== null && Number.isFinite(activeView.netDex)
        ? activeView.netDex
        : activeRows.length > 0
          ? sumDex
          : null;

    const bounds = getEtSessionBoundsMs(effectiveRefMs);
    const isStaticPrimary = activeView.effectiveFeed === 'STATIC_PREMARKET';
    const staticStartMs = effStaticBaseline?.captured_at_ms
      ? Math.min(bounds.rthOpenMs, effStaticBaseline.captured_at_ms)
      : bounds.rthOpenMs;
    const staticEndMs = bounds.rthCloseMs;

    const etNowMin = getEtParts(effectiveRefMs).minutesFromMidnight;
    const delayedStartMs =
      etNowMin >= 14 * 60 + 30
        ? bounds.powerHourStartMs
        : bounds.rthOpenMs;
    const delayedEndMs = bounds.rthCloseMs;

    const primaryStartMs = isStaticPrimary ? staticStartMs : delayedStartMs;
    const primaryEndMs = isStaticPrimary ? staticEndMs : delayedEndMs;
    const primaryRemMs = Math.max(0, primaryEndMs - effectiveRefMs);

    // Live GEX Wall Gate driven directly by the user's Movement Thresholds preset
    const cfgGateKey = `${baseDrawSym}|${gexStabCfg.spotPct}|${gexStabCfg.wallPct}|${gexStabCfg.netGexPct}|${gexStabCfg.softRefreshSec}|${gexStabCfg.softSpotPct}|${gexStabCfg.softWallPct}|${gexStabCfg.softNetGexPct}`;
    let gatedCw = effCwInput;
    let gatedPw = effPwInput;
    let gatedFlip = effFlipInput;
    let gatedRows = effSourceRows;
    let gatedNetGex = effNetGexInput;

    if (isLive && activeGexFeedMode !== 'static' && effSourceRows.length > 0) {
      const prevGate = gexWallGateRef.current;
      const nowGateMs = Date.now();
      const isPureLivePreset = gexStabCfg.spotPct <= 0.02 && gexStabCfg.wallPct <= 0.02;
      if (!prevGate || prevGate.key !== cfgGateKey || isPureLivePreset) {
        gexWallGateRef.current = {
          key: cfgGateKey,
          anchoredAtMs: nowGateMs,
          spot: curSpot,
          netGex: effNetGexInput ?? 0,
          cw: effCwInput,
          pw: effPwInput,
          flip: effFlipInput,
          rows: effSourceRows,
        };
      } else {
        const baseS = Math.max(prevGate.spot, curSpot, 1);
        const spotPctMove = Math.abs(curSpot - prevGate.spot) / baseS;
        const netPctMove = Math.abs((effNetGexInput ?? 0) - prevGate.netGex) / Math.max(Math.abs(prevGate.netGex), 1_000_000);
        const wallPctDiff = (a: number | null, b: number | null) =>
          a === null && b === null ? 0 : a === null || b === null ? 1 : Math.abs(a - b) / baseS;
        const maxWallMove = Math.max(
          wallPctDiff(effCwInput, prevGate.cw),
          wallPctDiff(effPwInput, prevGate.pw),
          wallPctDiff(effFlipInput, prevGate.flip),
        );
        const immHit =
          (gexStabCfg.spotPct > 0 && spotPctMove >= gexStabCfg.spotPct / 100) ||
          (gexStabCfg.wallPct > 0 && maxWallMove >= gexStabCfg.wallPct / 100) ||
          (gexStabCfg.netGexPct > 0 && netPctMove >= gexStabCfg.netGexPct / 100);
        const softHit =
          nowGateMs - prevGate.anchoredAtMs >= gexStabCfg.softRefreshSec * 1000 &&
          ((gexStabCfg.softSpotPct > 0 && spotPctMove >= gexStabCfg.softSpotPct / 100) ||
            (gexStabCfg.softWallPct > 0 && maxWallMove >= gexStabCfg.softWallPct / 100) ||
            (gexStabCfg.softNetGexPct > 0 && netPctMove >= gexStabCfg.softNetGexPct / 100));

        if (immHit || softHit) {
          gexWallGateRef.current = {
            key: cfgGateKey,
            anchoredAtMs: nowGateMs,
            spot: curSpot,
            netGex: effNetGexInput ?? 0,
            cw: effCwInput,
            pw: effPwInput,
            flip: effFlipInput,
            rows: effSourceRows,
          };
        } else {
          gatedCw = prevGate.cw;
          gatedPw = prevGate.pw;
          gatedFlip = prevGate.flip;
          gatedRows = prevGate.rows;
          gatedNetGex = prevGate.netGex;
        }
      }
    }

    // Touch-Lock Anti-Runaway Stabilizer (skipped in Live preset so user gets immediate tracking when desired)
    if (touchLockRef.current.sym !== baseDrawSym) {
      touchLockRef.current = { sym: baseDrawSym, cw: null, pw: null, flip: null };
    }
    const lockMult = gexStabCfg.spotPct <= 0.02 ? 0 : (gexTrailCfg.touchLockRadiusMult ?? 1.0);
    const approxStep = Math.max(curSpot * Math.max(0.0005, gexStabCfg.wallPct / 100), 2);
    const lockEnter = approxStep * 1.15 * lockMult;
    const lockRelease = lockEnter * 1.85;
    const applyTouchLock = (prevLocked: number | null, incoming: number | null): number | null => {
      if (lockMult <= 0 || !isLive || curSpot <= 0) return incoming;
      if (prevLocked !== null && incoming !== null) {
        const distPrev = Math.abs(curSpot - prevLocked);
        const shiftDist = Math.abs(incoming - prevLocked);
        if (distPrev <= lockEnter && shiftDist <= approxStep * 2.5) {
          return prevLocked;
        }
        if (distPrev <= lockRelease && shiftDist <= approxStep * 1.6) {
          return prevLocked;
        }
      }
      if (incoming !== null && Math.abs(curSpot - incoming) <= lockEnter) {
        return incoming;
      }
      return incoming;
    };
    const stabilizedDelayedCw =
      activeGexFeedMode === 'static' ? null : applyTouchLock(touchLockRef.current.cw, gatedCw);
    const stabilizedDelayedPw =
      activeGexFeedMode === 'static' ? null : applyTouchLock(touchLockRef.current.pw, gatedPw);
    const stabilizedDelayedFlip =
      activeGexFeedMode === 'static' ? null : applyTouchLock(touchLockRef.current.flip, gatedFlip);
    touchLockRef.current.cw = stabilizedDelayedCw;
    touchLockRef.current.pw = stabilizedDelayedPw;
    touchLockRef.current.flip = stabilizedDelayedFlip;

    return {
      isLive,
      effectiveRefMs,
      curSpot,
      activeView,
      rows: activeGexFeedMode === 'static' ? activeRows : gatedRows,
      delayedRows: activeGexFeedMode === 'static' ? [] : gatedRows,
      staticRows: activeGexFeedMode === 'delayed' ? [] : effStaticBaseline?.gex_levels_top || [],
      allDelayedRows: gatedRows,
      allStaticRows: effStaticBaseline?.gex_levels_top || [],
      allDelayedWalls: {
        cw: stabilizedDelayedCw ?? gatedCw,
        pw: stabilizedDelayedPw ?? gatedPw,
        flip: stabilizedDelayedFlip ?? gatedFlip,
      },
      allStaticWalls: {
        cw: effStaticBaseline?.call_wall_nq ?? null,
        pw: effStaticBaseline?.put_wall_nq ?? null,
        flip: effStaticBaseline?.gamma_flip_nq ?? null,
      },
      delayedWalls:
        activeGexFeedMode === 'static'
          ? { cw: null, pw: null, flip: null, netGex: null, netDex: null }
          : {
              cw: stabilizedDelayedCw,
              pw: stabilizedDelayedPw,
              flip: stabilizedDelayedFlip,
              netGex: gatedNetGex,
              netDex: effNetDexInput,
            },
      staticWalls:
        activeGexFeedMode === 'delayed'
          ? { cw: null, pw: null, flip: null, netGex: null, netDex: null }
          : {
              cw: effStaticBaseline?.call_wall_nq ?? null,
              pw: effStaticBaseline?.put_wall_nq ?? null,
              flip: effStaticBaseline?.gamma_flip_nq ?? null,
              netGex: effStaticBaseline?.net_gex ?? null,
              netDex: effStaticBaseline?.net_dex ?? null,
            },
      effCallWall: activeView.callWallNq,
      effPutWall: activeView.putWallNq,
      effGammaFlip: activeView.gammaFlipNq,
      netGex: effectiveNetGex,
      netDex: effectiveNetDex,
      isStaticPrimary,
      gexWindow: {
        startMs: primaryStartMs,
        endMs: primaryEndMs,
        remainingMs: primaryRemMs,
        isValid: primaryRemMs > 0,
        label: formatZoneWindow(primaryStartMs, primaryEndMs, activeTz),
      },
      dexWindow: {
        startMs: primaryStartMs,
        endMs: primaryEndMs,
        remainingMs: primaryRemMs,
        isValid: primaryRemMs > 0,
        label: formatZoneWindow(primaryStartMs, primaryEndMs, activeTz),
      },
      staticWindow: {
        startMs: staticStartMs,
        endMs: staticEndMs,
        remainingMs: Math.max(0, staticEndMs - effectiveRefMs),
        isValid: staticEndMs > effectiveRefMs,
        label: formatZoneWindow(staticStartMs, staticEndMs, activeTz),
      },
      delayedWindow: {
        startMs: delayedStartMs,
        endMs: delayedEndMs,
        remainingMs: Math.max(0, delayedEndMs - effectiveRefMs),
        isValid: delayedEndMs > effectiveRefMs,
        label: formatZoneWindow(delayedStartMs, delayedEndMs, activeTz),
      },
    };
  }, [
    autoRefresh,
    endTs,
    replayActive,
    isExternalBacktestChart,
    replayGexSnap,
    activeCandles,
    minuteClockMs,
    lastUpdatedMs,
    liveSpot,
    gexLevels,
    gexKeyLevels,
    netGex,
    netDex,
    callWallNq,
    putWallNq,
    gammaFlipNq,
    premarketStatic,
    activeGexFeedMode,
    activeTz,
    baseDrawSym,
    gexTrailCfg.touchLockRadiusMult,
    gexStabCfg,
  ]);

  // Keep latest candles + live GEX refs synchronized for 1s / midpoint / close capture
  activeCandlesLatestRef.current = activeCandles;
  liveGexLatestRef.current = {
    delayedRows: liveGexContext.delayedRows,
    staticRows: liveGexContext.staticRows,
    delayedWalls: liveGexContext.delayedWalls,
    staticWalls: liveGexContext.staticWalls,
    curSpot: liveGexContext.curSpot,
  };

  const pushRecordedGexFrame = useCallback(
    (frame: GexZoneFrame, shouldBump = true): boolean => {
      if (!Number.isFinite(frame.t) || frame.t <= 0 || !frame.strikes.length || frame.spot <= 0) return false;
      const list = gexZoneFramesRef.current;
      const sec = Math.floor(frame.t / 1000);
      const rankSrc = (src: GexZoneFrame['source']) =>
        src === 'chain_refresh' ? 5 : src === 'candle_close' ? 4 : src === 'candle_mid' ? 3 : src === '1s' ? 2 : 1;

      if (frame.feed === 'DAILY' || frame.source === 'eod_archive' || frame.source === 'vault' || frame.source === 'deribit') {
        const dKey = getFuturesSessionDayKey(frame.t);
        const prevD = dailyFramesCacheRef.current.get(dKey);
        if (!prevD || getGexSourceRank(frame.source) >= getGexSourceRank(prevD.source)) {
          dailyFramesCacheRef.current.set(dKey, frame);
        }
      }

      // Never overwrite finalized past seconds; only upgrade or update the active current second when data changes
      let sameSecIdx = -1;
      for (let i = list.length - 1; i >= Math.max(0, list.length - 8); i--) {
        if (list[i].feed === frame.feed && Math.floor(list[i].t / 1000) === sec) {
          sameSecIdx = i;
          break;
        }
        if (list[i].t < frame.t - 4000) break;
      }
      if (sameSecIdx >= 0) {
        const prev = list[sameSecIdx];
        const upgraded = rankSrc(frame.source) > rankSrc(prev.source);
        const activeUpdated =
          frame.source === prev.source &&
          (frame.spot !== prev.spot || frame.net_gex !== prev.net_gex || frame.net_dex !== prev.net_dex);
        if (upgraded || activeUpdated) {
          list[sameSecIdx] = frame;
          if (shouldBump) setGexFramesVersion((v) => (v + 1) % 100000);
          return true;
        }
        return false;
      }

      if (list.length === 0 || frame.t >= list[list.length - 1].t) {
        list.push(frame);
      } else {
        list.push(frame);
        list.sort((a, b) => a.t - b.t);
      }
      if (list.length > 7200) {
        list.splice(0, list.length - 7200);
      }
      if (shouldBump) {
        setGexFramesVersion((v) => (v + 1) % 100000);
      }
      const nowMs = Date.now();
      if (!isExternalBacktestChart && nowMs - lastIdbGexFlushRef.current >= 20_000 && list.length >= 4) {
        lastIdbGexFlushRef.current = nowMs;
        void saveGexZoneFramesToIdb(baseDrawSym, list.slice(-1500)).catch(() => {});
      }
      return true;
    },
    [baseDrawSym, isExternalBacktestChart],
  );

  // Clear local buffer when switching market symbol before rehydrating from IDB + Server
  useEffect(() => {
    gexZoneFramesRef.current = [];
    dailyFramesCacheRef.current.clear();
    fetchedZonesSpanRef.current = { sym: '', from: 0, to: 0, days: -1 };
    prevRecordedBarTRef.current = null;
    midCapturedBarTRef.current = null;
    prevChainUpdatedMsRef.current = 0;
    setGexFramesVersion((v) => (v + 1) % 100000);
  }, [baseDrawSym]);

  // Seed recorded GEX/DEX zone frames immediately when provided by Backtest session bundle
  useEffect(() => {
    if (!externalGexZoneFrames || !externalGexZoneFrames.length) return;
    const map = new Map<string, GexZoneFrame>();
    for (const f of gexZoneFramesRef.current) {
      if (!f || !Number.isFinite(f.t)) continue;
      map.set(`${f.feed}:${Math.floor(f.t / 1000)}`, f);
    }
    for (const f of externalGexZoneFrames) {
      if (!f || !Number.isFinite(f.t) || !f.strikes?.length) continue;
      const k = `${f.feed}:${Math.floor(f.t / 1000)}`;
      const prev = map.get(k);
      if (!prev || getGexSourceRank(f.source) >= getGexSourceRank(prev.source)) {
        map.set(k, f);
      }
    }
    const nextSorted = [...map.values()].sort((a, b) => a.t - b.t).slice(-12000);
    gexZoneFramesRef.current = nextSorted;
    const nextDaily = new Map<string, GexZoneFrame>();
    for (const f of nextSorted) {
      if (f.feed === 'DAILY' || f.source === 'eod_archive' || f.source === 'vault' || f.source === 'deribit') {
        const dKey = getFuturesSessionDayKey(f.t);
        const prevD = nextDaily.get(dKey);
        if (!prevD || getGexSourceRank(f.source) >= getGexSourceRank(prevD.source)) {
          nextDaily.set(dKey, f);
        }
      }
    }
    dailyFramesCacheRef.current = nextDaily;
    setGexZoneFramesMeta({
      count: nextSorted.length,
      earliestIso: nextSorted.length ? new Date(nextSorted[0].t).toISOString().slice(0, 10) : null,
    });
    setGexFramesVersion((v) => (v + 1) % 100000);
  }, [externalGexZoneFrames]);

  // Hydrate recorded time-sliced GEX & DEX frames (IDB + Server /api/gex/zones-history up to 20 years)
  // Enabled for BOTH live workspace AND historical Backtester (strictly causal <= endTs!)
  useEffect(() => {
    if (!gexVisible) return;
    let cancelled = false;
    const tfMs = timeframeDurationMs(timeframe);
    const lookbackDays = isExternalBacktestChart ? Math.max(gexHistoricDays, 7300) : gexHistoricDays;

    const mergeSortedFrames = (incoming: GexZoneFrame[]) => {
      if (!incoming.length) return;
      const map = new Map<string, GexZoneFrame>();
      for (const f of gexZoneFramesRef.current) {
        if (!f || !Number.isFinite(f.t)) continue;
        map.set(`${f.feed}:${Math.floor(f.t / 1000)}`, f);
      }
      for (const f of incoming) {
        if (!f || !Number.isFinite(f.t) || !f.strikes?.length) continue;
        const k = `${f.feed}:${Math.floor(f.t / 1000)}`;
        const prev = map.get(k);
        if (!prev || getGexSourceRank(f.source) > getGexSourceRank(prev.source)) {
          map.set(k, f);
        }
      }
      const nextSorted = [...map.values()].sort((a, b) => a.t - b.t).slice(-12000);
      gexZoneFramesRef.current = nextSorted;
      const nextDaily = new Map<string, GexZoneFrame>();
      for (const f of nextSorted) {
        if (f.feed === 'DAILY' || f.source === 'eod_archive' || f.source === 'vault' || f.source === 'deribit') {
          const dKey = getFuturesSessionDayKey(f.t);
          const prevD = nextDaily.get(dKey);
          if (!prevD || getGexSourceRank(f.source) >= getGexSourceRank(prevD.source)) {
            nextDaily.set(dKey, f);
          }
        }
      }
      dailyFramesCacheRef.current = nextDaily;
      setGexFramesVersion((v) => (v + 1) % 100000);
    };

    if (!isExternalBacktestChart) {
      void loadGexZoneFramesFromIdb(baseDrawSym).then((localFrames) => {
        if (!cancelled && localFrames.length > 0) {
          mergeSortedFrames(localFrames);
        }
      });
    }

    let fullRangeLoaded = false;
    const loadServerFrames = (incrementalOnly = false) => {
      if (incrementalOnly && typeof document !== 'undefined' && document.hidden) return;
      const bars = activeCandlesLatestRef.current;
      const useTrailingOnly = incrementalOnly || (bars.length === 0 && !isExternalBacktestChart);
      const reqFrom = useTrailingOnly
        ? Math.max(1, Date.now() - 86_400_000)
        : bars.length > 0
          ? Math.max(1, bars[0].t - 86_400_000 * 3)
          : 0;
      const reqTo =
        endTs !== null
          ? endTs + tfMs
          : bars.length > 0
            ? bars[bars.length - 1].t + tfMs * 2
            : 0;
      const effDays = useTrailingOnly ? 1 : lookbackDays;
      const fromParam = reqFrom > 0 ? `&from=${reqFrom}` : '';
      const toParam = reqTo > 0 ? `&to=${reqTo}` : '';
      if (!useTrailingOnly) {
        fetchedZonesSpanRef.current = { sym: baseDrawSym, from: reqFrom, to: reqTo, days: lookbackDays };
      }
      fetch(
        `/api/gex/zones-history?symbol=${encodeURIComponent(baseDrawSym)}&days=${effDays}&tfMs=${tfMs}${fromParam}${toParam}`,
      )
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (cancelled || !data) return;
          if (!useTrailingOnly || bars.length === 0) fullRangeLoaded = true;
          setGexZoneFramesMeta({
            count: Number(data.total_frames_recorded || 0),
            earliestIso: typeof data.earliest_iso === 'string' ? data.earliest_iso : null,
          });
          if (Array.isArray(data.frames)) {
            mergeSortedFrames(data.frames);
          }
        })
        .catch(() => {});
    };

    const bootDelayMs = candles.length === 0 && !isExternalBacktestChart ? 1500 : 0;
    const bootTimer = window.setTimeout(() => {
      if (!cancelled) loadServerFrames(false);
    }, bootDelayMs);
    const timer = !isExternalBacktestChart && marketOpen
      ? window.setInterval(() => loadServerFrames(fullRangeLoaded), 120_000)
      : null;
    return () => {
      cancelled = true;
      window.clearTimeout(bootTimer);
      if (timer !== null) window.clearInterval(timer);
    };
  }, [
    gexVisible,
    baseDrawSym,
    gexHistoricDays,
    timeframe,
    isExternalBacktestChart,
    marketOpen,
    candles.length > 0 ? Math.floor(candles[0].t / 86_400_000) : 0,
    endTs !== null ? Math.floor(endTs / 86_400_000) : 0,
  ]);

  // Trigger A: Double-verify immediately whenever the live options chain refreshes
  useEffect(() => {
    if (!gexVisible || replayActive || isExternalBacktestChart) return;
    if (!lastUpdatedMs || lastUpdatedMs === prevChainUpdatedMsRef.current) return;
    prevChainUpdatedMsRef.current = lastUpdatedMs;

    const nowMs = Date.now();
    const spot = liveGexContext.curSpot;
    if (spot <= 0) return;

    let changed = false;
    if (effectiveGex15m && liveGexContext.delayedRows.length > 0) {
      if (
        pushRecordedGexFrame(
          {
            t: nowMs,
            feed: '15M',
            source: 'chain_refresh',
            spot,
            net_gex: liveGexContext.delayedWalls.netGex ?? 0,
            net_dex: liveGexContext.delayedWalls.netDex ?? 0,
            call_wall_nq: liveGexContext.delayedWalls.cw,
            put_wall_nq: liveGexContext.delayedWalls.pw,
            gamma_flip_nq: liveGexContext.delayedWalls.flip,
            strikes: liveGexContext.delayedRows
              .slice()
              .sort((a, b) => Math.max(Math.abs(b.gex), Math.abs(b.dex) * 0.25) - Math.max(Math.abs(a.gex), Math.abs(a.dex) * 0.25))
              .slice(0, 48)
              .map((r) => ({ s: r.nq_strike, g: r.gex, d: r.dex })),
          },
          false,
        )
      ) {
        changed = true;
      }
    }
    if (effectiveGexDaily && liveGexContext.staticRows.length > 0) {
      if (
        pushRecordedGexFrame(
          {
            t: nowMs,
            feed: 'DAILY',
            source: 'chain_refresh',
            spot,
            net_gex: liveGexContext.staticWalls.netGex ?? 0,
            net_dex: liveGexContext.staticWalls.netDex ?? 0,
            call_wall_nq: liveGexContext.staticWalls.cw,
            put_wall_nq: liveGexContext.staticWalls.pw,
            gamma_flip_nq: liveGexContext.staticWalls.flip,
            strikes: liveGexContext.staticRows
              .slice()
              .sort((a, b) => Math.max(Math.abs(b.gex), Math.abs(b.dex) * 0.25) - Math.max(Math.abs(a.gex), Math.abs(a.dex) * 0.25))
              .slice(0, 48)
              .map((r) => ({ s: r.nq_strike, g: r.gex, d: r.dex })),
          },
          false,
        )
      ) {
        changed = true;
      }
    }
    if (changed) {
      setGexFramesVersion((v) => (v + 1) % 100000);
    }
  }, [
    gexVisible,
    replayActive,
    isExternalBacktestChart,
    lastUpdatedMs,
    effectiveGex15m,
    effectiveGexDaily,
    liveGexContext.curSpot,
    liveGexContext.delayedRows,
    liveGexContext.staticRows,
    liveGexContext.delayedWalls,
    liveGexContext.staticWalls,
    pushRecordedGexFrame,
  ]);

  // Trigger B: 1s real-time recorder + candle midpoint & candle close verification (paused when market is closed)
  useEffect(() => {
    if (!gexVisible || !autoRefresh || !marketOpen || replayActive || isExternalBacktestChart) return;
    if (!effectiveGex15m && !effectiveGexDaily && !effectiveDex15m && !effectiveDexDaily) return;
    let lastSig = '';

    const captureStep = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      const snap = liveGexLatestRef.current;
      if (!snap || snap.curSpot <= 0) return;
      const nowMs = Date.now();
      const bars = activeCandlesLatestRef.current;
      const tfMs = timeframeDurationMs(timeframe);
      const lastBar = bars.length > 0 ? bars[bars.length - 1] : null;
      const zonesVisibleNow = false;

      const emitFeeds = (stampMs: number, source: GexZoneFrame['source'], bump: boolean) => {
        if ((effectiveGex15m || effectiveDex15m) && snap.delayedRows.length > 0) {
          pushRecordedGexFrame(
            {
              t: stampMs,
              feed: '15M',
              source,
              spot: snap.curSpot,
              net_gex: snap.delayedWalls.netGex ?? 0,
              net_dex: snap.delayedWalls.netDex ?? 0,
              call_wall_nq: snap.delayedWalls.cw,
              put_wall_nq: snap.delayedWalls.pw,
              gamma_flip_nq: snap.delayedWalls.flip,
              strikes: snap.delayedRows
                .slice()
                .sort((a, b) => Math.max(Math.abs(b.gex), Math.abs(b.dex) * 0.2) - Math.max(Math.abs(a.gex), Math.abs(a.dex) * 0.2))
                .slice(0, 48)
                .map((r) => ({ s: r.nq_strike, g: r.gex, d: r.dex })),
            },
            bump,
          );
        }
        if ((effectiveGexDaily || effectiveDexDaily) && snap.staticRows.length > 0) {
          pushRecordedGexFrame(
            {
              t: stampMs,
              feed: 'DAILY',
              source,
              spot: snap.curSpot,
              net_gex: snap.staticWalls.netGex ?? 0,
              net_dex: snap.staticWalls.netDex ?? 0,
              call_wall_nq: snap.staticWalls.cw,
              put_wall_nq: snap.staticWalls.pw,
              gamma_flip_nq: snap.staticWalls.flip,
              strikes: snap.staticRows
                .slice()
                .sort((a, b) => Math.max(Math.abs(b.gex), Math.abs(b.dex) * 0.2) - Math.max(Math.abs(a.gex), Math.abs(a.dex) * 0.2))
                .slice(0, 48)
                .map((r) => ({ s: r.nq_strike, g: r.gex, d: r.dex })),
            },
            bump,
          );
        }
      };

      let forceVisualBump = false;
      // Candle Close snapshot when active candle rolls to next bar
      if (lastBar) {
        if (prevRecordedBarTRef.current !== null && lastBar.t > prevRecordedBarTRef.current) {
          const closeStamp = Math.min(nowMs - 1, prevRecordedBarTRef.current + tfMs - 1);
          emitFeeds(closeStamp, 'candle_close', false);
          forceVisualBump = zonesVisibleNow;
        }
        prevRecordedBarTRef.current = lastBar.t;

        // Candle Midpoint snapshot at 50% of active candle lifetime (for >= 5s timeframes)
        if (tfMs >= 4000 && nowMs >= lastBar.t + tfMs * 0.5 && midCapturedBarTRef.current !== lastBar.t) {
          midCapturedBarTRef.current = lastBar.t;
          emitFeeds(Math.floor(lastBar.t + tfMs * 0.5), 'candle_mid', false);
          forceVisualBump = zonesVisibleNow;
        }
      }

      // 1-second rolling snapshot (only bump canvas redraw when spot/walls/exposures actually change)
      const curSig = `${snap.curSpot}|${snap.delayedWalls.cw ?? ''}|${snap.delayedWalls.pw ?? ''}|${snap.delayedWalls.flip ?? ''}|${Math.round((snap.delayedWalls.netGex ?? 0) / 1000)}|${Math.round((snap.delayedWalls.netDex ?? 0) / 1000)}|${lastBar?.t ?? 0}`;
      const sigChanged = curSig !== lastSig;
      if (sigChanged) lastSig = curSig;
      const periodicBump = sigChanged && zonesVisibleNow && nowMs - lastZoneVisualBumpRef.current >= 900;
      const shouldVisualBump = forceVisualBump || periodicBump;
      if (shouldVisualBump) lastZoneVisualBumpRef.current = nowMs;
      emitFeeds(Math.floor(nowMs / 1000) * 1000, '1s', shouldVisualBump);
    };

    captureStep();
    const timer = window.setInterval(captureStep, 1000);
    return () => window.clearInterval(timer);
  }, [
    gexVisible,
    autoRefresh,
    marketOpen,
    replayActive,
    isExternalBacktestChart,
    effectiveGex15m,
    effectiveGexDaily,
    effectiveDex15m,
    effectiveDexDaily,
    timeframe,
    pushRecordedGexFrame,
  ]);

  // Trigger C: Backtest Replay causal step capture (strictly <= endTs as replay bar advances)
  useEffect(() => {
    if (!isExternalBacktestChart || !gexVisible || endTs === null) return;
    const rows = liveGexContext.rows;
    if (!rows.length || liveGexContext.curSpot <= 0) return;
    pushRecordedGexFrame(
      {
        t: endTs,
        feed: '15M',
        source: 'candle_close',
        spot: liveGexContext.curSpot,
        net_gex: liveGexContext.netGex ?? 0,
        net_dex: liveGexContext.netDex ?? 0,
        call_wall_nq: liveGexContext.effCallWall,
        put_wall_nq: liveGexContext.effPutWall,
        gamma_flip_nq: liveGexContext.effGammaFlip,
        strikes: rows
          .slice()
          .sort((a, b) => Math.max(Math.abs(b.gex), Math.abs(b.dex) * 0.2) - Math.max(Math.abs(a.gex), Math.abs(a.dex) * 0.2))
          .slice(0, 48)
          .map((r) => ({ s: r.nq_strike, g: r.gex, d: r.dex })),
      },
      true,
    );
  }, [
    isExternalBacktestChart,
    gexVisible,
    endTs,
    liveGexContext.curSpot,
    liveGexContext.rows,
    liveGexContext.netGex,
    liveGexContext.netDex,
    liveGexContext.effCallWall,
    liveGexContext.effPutWall,
    liveGexContext.effGammaFlip,
    pushRecordedGexFrame,
  ]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const initW = Math.max(Math.floor(el.clientWidth), 560);
    setContainerWidth((prev) => (prev === initW ? prev : initW));
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.floor(entry.contentRect.width);
        if (w > 100) {
          setContainerWidth((prev) => (prev === w ? prev : w));
        }
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Cumulative Delta & Cumulative Volume series across full loaded buffer (WeakMap-cached per candle)
  const cumulativeSeries = useMemo(() => {
    let runDelta = 0;
    let runVol = 0;
    let hasCumDelta = false;
    let hasCumData = false;
    const lastIdx = activeCandles.length - 1;
    return activeCandles.map((c, idx) => {
      let s: ReturnType<typeof deriveCandleSummary>;
      const cached = idx < lastIdx ? CANDLE_SUMMARY_CACHE.get(c) : undefined;
      if (
        cached &&
        cached.v === c.v &&
        cached.c === c.c &&
        cached.h === c.h &&
        cached.l === c.l &&
        cached.lvlLen === c.levels.length
      ) {
        s = cached.summary;
      } else {
        s = deriveCandleSummary(c);
        if (idx < lastIdx) {
          CANDLE_SUMMARY_CACHE.set(c, {
            v: c.v,
            c: c.c,
            h: c.h,
            l: c.l,
            lvlLen: c.levels.length,
            summary: s,
          });
        }
      }
      const useDelta = !exactTicksOnly || s.hasRealDelta;
      if (s.hasVolumeData && useDelta) {
        runDelta += s.delta;
        hasCumData = true;
      }
      if (s.hasRealDelta) {
        hasCumDelta = true;
      }
      runVol += s.vol;
      return {
        ...s,
        hasCumDelta,
        hasCumData,
        cumDelta: runDelta,
        cumVol: runVol,
        cumDeltaRatio: runVol > 0 ? runDelta / runVol : 0,
      };
    });
  }, [activeCandles, exactTicksOnly]);

  // Quantized viewport-scoped indicator window so deep-history scrolling never scans tens of thousands of off-screen bars
  const indicatorBounds = useMemo(() => {
    const total = activeCandles.length;
    if (total <= 2200) {
      return { offset: 0, end: total };
    }
    const slotsCount = Math.max(1, Math.min(total, candleLimit));
    const minPan = -Math.max(12, Math.round(slotsCount * 0.9));
    const maxPan = Math.max(0, total - slotsCount);
    const clampedPan = Math.min(Math.max(panBars, minPan), maxPan);
    const rightEdgeIndex = total - clampedPan;
    const leftEdgeIndex = rightEdgeIndex - slotsCount;
    const rawStart = Math.max(0, Math.floor(leftEdgeIndex) - 1500);
    const rawEnd = Math.min(total, Math.ceil(rightEdgeIndex) + 60);
    const chunk = 180;
    const offset = Math.max(0, Math.floor(rawStart / chunk) * chunk);
    const end = Math.min(total, Math.ceil(rawEnd / chunk) * chunk);
    return { offset, end };
  }, [activeCandles.length, panBars, candleLimit]);

  const indicatorSlice = useMemo(() => {
    if (indicatorBounds.offset === 0 && indicatorBounds.end === activeCandles.length) {
      return activeCandles;
    }
    return activeCandles.slice(indicatorBounds.offset, indicatorBounds.end);
  }, [activeCandles, indicatorBounds.offset, indicatorBounds.end]);

  const fullIndicators = useMemo(() => {
    if (!indicatorSlice.length) {
      return {
        rsi: [] as number[],
        offset: indicatorBounds.offset,
      };
    }
    return {
      rsi: rsiCfg.enabled ? computeRsiSeries(indicatorSlice, rsiCfg.period) : [],
      offset: indicatorBounds.offset,
    };
  }, [indicatorSlice, indicatorBounds.offset, rsiCfg]);

  // Evaluate enabled custom PineScript v5 indicators and merge directly into chart overlaySeries
  const pineOverlaySeries = useMemo(() => {
    const enabled = savedPineScripts.filter((s) => s.enabled && s.code.trim());
    if (!enabled.length || !indicatorSlice.length) return EMPTY_OVERLAY_SERIES;
    const out: ChartOverlaySeries[] = [];
    for (const sc of enabled) {
      try {
        const res = evaluatePineIndicator(sc.id, sc.code, indicatorSlice, {
          netGex: liveGexContext.delayedWalls.netGex ?? 0,
          netDex: liveGexContext.delayedWalls.netDex ?? 0,
          callWall: liveGexContext.delayedWalls.cw ?? liveGexContext.staticWalls.cw,
          putWall: liveGexContext.delayedWalls.pw ?? liveGexContext.staticWalls.pw,
          gammaFlip: liveGexContext.delayedWalls.flip ?? liveGexContext.staticWalls.flip,
          ivPct: 0,
          vix: vixSpot ?? 0,
        });
        if (res.series.length) out.push(...res.series);
      } catch {
        // isolate faulty user script so chart never crashes
      }
    }
    return out;
  }, [savedPineScripts, indicatorSlice, liveGexContext, vixSpot]);

  const overlaySeries = useMemo(
    () => (pineOverlaySeries.length ? [...externalOverlaySeries, ...pineOverlaySeries] : externalOverlaySeries),
    [externalOverlaySeries, pineOverlaySeries],
  );

  const visibleWindow = useMemo(() => {
    const total = activeCandles.length;
    if (!total) {
      return {
        slice: [] as OrderflowCandle[],
        summarySlice: [] as typeof cumulativeSeries,
        startIdx: 0,
        endIdx: 0,
        leftEdgeIndex: 0,
        firstBarSlot: 0,
        slotsCount: Math.max(1, candleLimit),
        rsiSlice: [] as number[],
      };
    }
    const slotsCount = Math.max(1, Math.min(total, candleLimit));
    const minPan = -Math.max(12, Math.round(slotsCount * 0.9));
    const maxPan = Math.max(0, total - slotsCount);
    const clampedPan = Math.min(Math.max(panBars, minPan), maxPan);

    const rightEdgeIndex = total - clampedPan;
    const leftEdgeIndex = rightEdgeIndex - slotsCount;
    const startIdx = Math.max(0, Math.floor(leftEdgeIndex));
    const endIdx = Math.min(total, Math.ceil(rightEdgeIndex));
    const firstBarSlot = startIdx - leftEdgeIndex;
    const slice = activeCandles.slice(startIdx, endIdx);

    const rOff = fullIndicators.offset;
    const rsiSlice: number[] = fullIndicators.rsi.length
      ? slice.map((_, i) => fullIndicators.rsi[startIdx + i - rOff] ?? NaN)
      : [];

    return {
      slice,
      summarySlice: cumulativeSeries.slice(startIdx, endIdx),
      startIdx,
      endIdx,
      leftEdgeIndex,
      firstBarSlot,
      slotsCount,
      rsiSlice,
    };
  }, [activeCandles, cumulativeSeries, panBars, candleLimit, fullIndicators]);

  useEffect(() => {
    if (activeCandles.length > 0 && visibleWindow.startIdx <= Math.max(10, Math.floor(candleLimit * 0.25))) {
      const now = Date.now();
      if (onNeedOlderHistoryRef.current && now - lastOlderFetchAtRef.current > 1200) {
        lastOlderFetchAtRef.current = now;
        onNeedOlderHistoryRef.current(activeCandles[0].t);
      }
    }
  }, [activeCandles, visibleWindow.startIdx, candleLimit]);

  // Automatically upgrade panned 1m Crypto/Gold windows with Binance aggTrades footprints
  useEffect(() => {
    if (!onNeedWindowFootprintRef.current || timeframe !== '1m') return;
    if (symbol !== 'BTC' && symbol !== 'GC') return;
    const vis = visibleWindow.slice;
    if (!vis.length) return;
    const missing = vis.filter((c) => !c.isExactFootprint && c.v > 0);
    if (!missing.length) return;
    const targetEndT = missing[missing.length - 1].T;
    const now = Date.now();
    if (!attemptedPanEndRef.current.has(targetEndT) && now - lastPanFootprintAtRef.current > 900) {
      attemptedPanEndRef.current.add(targetEndT);
      lastPanFootprintAtRef.current = now;
      onNeedWindowFootprintRef.current(targetEndT);
    }
  }, [symbol, timeframe, visibleWindow.slice]);

  const activeVpRange = draftVpRange || fixedVpRange;
  const vpSourceInfo = useMemo(() => {
    if (!activeCandles.length || !activeVpRange) {
      return {
        slice: [] as OrderflowCandle[],
        label: 'Draw Fixed VP',
        startTs: null as number | null,
        endTs: null as number | null,
      };
    }
    const loT = Math.min(activeVpRange.t1, activeVpRange.t2);
    const hiT = Math.max(activeVpRange.t1, activeVpRange.t2);
    const stepTol = Math.max(timeframeDurationMs(timeframe) * 0.5, 500);
    const slice = sliceCandlesByTime(activeCandles, loT - stepTol, hiT + stepTol);
    return {
      slice,
      label: slice.length ? `Fixed VP (${slice.length}c)` : 'Empty Fixed VP Range',
      startTs: loT,
      endTs: hiT,
    };
  }, [activeCandles, activeVpRange, timeframe]);

  const barStepMs = useMemo(() => {
    if (activeCandles.length >= 2) {
      const diffs: number[] = [];
      for (let i = Math.max(1, activeCandles.length - 40); i < activeCandles.length; i++) {
        const d = activeCandles[i].t - activeCandles[i - 1].t;
        if (d > 0) diffs.push(d);
      }
      if (diffs.length) {
        diffs.sort((a, b) => a - b);
        return diffs[Math.floor(diffs.length * 0.5)];
      }
    }
    return timeframeDurationMs(timeframe);
  }, [activeCandles, timeframe]);

  // 1. VWAP + Stdev Bands (18:00 ET futures session rollover + TradingView anchor/source customizable)
  const computedVwap = useMemo(() => computeVwapSeries(indicatorSlice, vwapCfg), [indicatorSlice, vwapCfg]);

  // 2. HVN Levels (clusters imbalanced high-volume nodes across bars without overlapping)
  const computedHvnZones = useMemo(() => computeHvnZones(indicatorSlice, hvnCfg), [indicatorSlice, hvnCfg]);

  // 3. Session Anchored Volume Profile (hourly, daily 18:00 ET, weekly, monthly · 2-500 bars/rows)
  const computedAnchoredVp = useMemo(
    () => computeAnchoredVp(indicatorSlice, visibleWindow.slice, anchoredVpCfg),
    [indicatorSlice, visibleWindow.slice, anchoredVpCfg],
  );

  // 4. Session Key Levels (#4 PDH/PDL/PDC, ONH/ONL, IBH/IBL, dPOC/dVAH/dVAL, Naked POCs)
  const computedSessionLevels = useMemo(
    () => computeSessionLevels(indicatorSlice, sessionLevelsCfg),
    [indicatorSlice, sessionLevelsCfg],
  );

  // 5. #12 Delta Flip, #52 Auto Swing AVWAPs, #47 Developing VA, #46 Composite Multi-Day VP, #48 Poor H/L, #51 ORB, #49 Simple TPO
  const computedDeltaFlips = useMemo(
    () => computeDeltaFlipSignals(indicatorSlice, deltaFlipCfg),
    [indicatorSlice, deltaFlipCfg],
  );
  const computedAutoAvwaps = useMemo(
    () => computeAutoSwingAvwaps(indicatorSlice, vwapCfg),
    [indicatorSlice, vwapCfg],
  );
  const computedDevelopingVa = useMemo(
    () => [],
    [],
  );
  const computedCompositeVp = useMemo(
    () => computeCompositeMultiDayVp(indicatorSlice, compositeVpCfg),
    [indicatorSlice, compositeVpCfg],
  );
  const computedPoorHl = useMemo(
    () => computePoorHighLowZones(indicatorSlice, poorHlCfg, Math.max(bucketStep, 0.25)),
    [indicatorSlice, poorHlCfg, bucketStep],
  );
  const computedOrbBoxes = useMemo(
    () => computeOrbBoxes(indicatorSlice, orbCfg),
    [indicatorSlice, orbCfg],
  );
  const computedSimpleTpo = useMemo(
    () => computeSimpleTpoProfile(indicatorSlice, simpleTpoCfg),
    [indicatorSlice, simpleTpoCfg],
  );

  const chartStats = useMemo(() => {
    const vis = visibleWindow.slice.length > 0 ? visibleWindow.slice : activeCandles.slice(-Math.min(activeCandles.length, candleLimit));
    if (!vis.length) {
      return {
        minP: 0,
        maxP: 1,
        autoMinP: 0,
        autoMaxP: 1,
        maxLvlTotal: 1,
        maxLvlSide: 1,
        maxCandleDelta: 1,
        baseStep: 1,
      };
    }

    let minP = Number.POSITIVE_INFINITY;
    let maxP = Number.NEGATIVE_INFINITY;
    let maxLvlTotal = 1e-6;
    let maxLvlSide = 1e-6;
    let maxCandleDelta = 1e-6;
    const stepSamples: number[] = [];

    const approxColW = containerRef.current
      ? Math.max(containerRef.current.clientWidth - 160, 400) / Math.max(vis.length, 1)
      : vis.length <= 160
        ? 24
        : 4;
    const needLevelScan = approxColW >= 18;
    const stepSampleStride = Math.max(1, Math.floor(vis.length / 32));

    for (let i = 0; i < vis.length; i++) {
      const c = vis[i];
      if (c.l < minP) minP = c.l;
      if (c.h > maxP) maxP = c.h;
      const absD = Math.abs(c.delta);
      if (absD > maxCandleDelta) maxCandleDelta = absD;
      if (needLevelScan) {
        const takeStep = i % stepSampleStride === 0;
        const lvls = c.levels;
        for (let j = 0; j < lvls.length; j++) {
          const lv = lvls[j];
          if (lv.price < minP) minP = lv.price;
          if (lv.price > maxP) maxP = lv.price;
          if (lv.totalVol > maxLvlTotal) maxLvlTotal = lv.totalVol;
          if (lv.bidVol > maxLvlSide) maxLvlSide = lv.bidVol;
          if (lv.askVol > maxLvlSide) maxLvlSide = lv.askVol;
          if (takeStep && j > 0) {
            const diff = Math.abs(lv.price - lvls[j - 1].price);
            if (diff > 1e-5) stepSamples.push(diff);
          }
        }
      }
    }

    stepSamples.sort((a, b) => a - b);
    const baseStep = stepSamples.length
      ? stepSamples[Math.floor(stepSamples.length * 0.35)]
      : Math.max((maxP - minP) * 0.04, 0.25);
    const spanRaw = Math.max(maxP - minP, 1e-6);
    const padTopP = Math.max(spanRaw * 0.085, baseStep * 1.3, (vis[0]?.c || 100) * 0.00025);
    const padBotP = Math.max(spanRaw * 0.135, baseStep * 1.9, (vis[0]?.c || 100) * 0.0004);
    const autoMinP = minP - padBotP;
    const autoMaxP = maxP + padTopP;

    let effMinP = autoMinP;
    let effMaxP = autoMaxP;
    if (!autoFitY && yCenterOverride !== null && ySpanOverride !== null && ySpanOverride > 0) {
      effMinP = yCenterOverride - ySpanOverride * 0.5;
      effMaxP = yCenterOverride + ySpanOverride * 0.5;
    }

    return {
      minP: effMinP,
      maxP: effMaxP,
      autoMinP,
      autoMaxP,
      maxLvlTotal,
      maxLvlSide,
      maxCandleDelta,
      baseStep,
    };
  }, [visibleWindow, activeCandles, candleLimit, autoFitY, yCenterOverride, ySpanOverride]);

  const chartStatsRef = useRef(chartStats);
  chartStatsRef.current = chartStats;

  const sideProfiles = useMemo(() => {
    const vpCandles = vpSourceInfo.slice;
    const { minP, maxP } = chartStats;
    const span = Math.max(maxP - minP, 1e-6);
    const binCount = vpBins;
    const binStep = span / binCount;

    const vpBids = new Float64Array(binCount);
    const vpAsks = new Float64Array(binCount);
    const vpTotals = new Float64Array(binCount);
    const ofDeltaByBin = new Float64Array(binCount);

    for (const c of vpCandles) {
      const div = getUnitDivisor(c);
      const isRealTickBar = Boolean(c.isExactFootprint || c.hasExchangeDelta);
      if (c.levels.length > 0 && (c.isExactFootprint || (!exactTicksOnly && c.hasSubBarProfile))) {
        for (const lv of c.levels) {
          const idx = Math.floor((lv.price - minP) / binStep);
          if (idx >= 0 && idx < binCount) {
            vpBids[idx] += lv.bidVol / div;
            vpAsks[idx] += lv.askVol / div;
            vpTotals[idx] += lv.totalVol / div;
            if (!exactTicksOnly || isRealTickBar) {
              const lvDelta = isRealTickBar ? lv.delta / div : (lv.askVol - lv.bidVol) / div;
              ofDeltaByBin[idx] += lvDelta;
            }
          }
        }
      } else if (c.v > 0) {
        const loIdx = Math.max(0, Math.floor((c.l - minP) / binStep));
        const hiIdx = Math.min(binCount - 1, Math.floor((c.h - minP) / binStep));
        const touched = Math.max(1, hiIdx - loIdx + 1);
        const perBin = c.v / div / touched;
        const perBinDelta = c.hasExchangeDelta
          ? c.delta / div / touched
          : exactTicksOnly
            ? 0
            : (c.c >= c.o ? 0.12 : -0.12) * perBin;
        for (let bi = loIdx; bi <= hiIdx; bi++) {
          vpTotals[bi] += perBin;
          if (!exactTicksOnly) {
            if (c.c >= c.o) {
              vpAsks[bi] += perBin * 0.56;
              vpBids[bi] += perBin * 0.44;
            } else {
              vpBids[bi] += perBin * 0.56;
              vpAsks[bi] += perBin * 0.44;
            }
          }
          ofDeltaByBin[bi] += perBinDelta;
        }
      }
    }

    let vpMax = 1e-6;
    let vpPocIdx = 0;
    let vpSum = 0;
    for (let i = 0; i < binCount; i++) {
      vpSum += vpTotals[i];
      if (vpTotals[i] > vpMax) {
        vpMax = vpTotals[i];
        vpPocIdx = i;
      }
    }

    const vpTarget = vpSum * vpVaPct;
    let vpVaLo = vpPocIdx;
    let vpVaHi = vpPocIdx;
    let vpVaAcc = vpTotals[vpPocIdx];
    while (vpVaAcc < vpTarget && (vpVaLo > 0 || vpVaHi < binCount - 1)) {
      const loV = vpVaLo > 0 ? vpTotals[vpVaLo - 1] : -1;
      const hiV = vpVaHi < binCount - 1 ? vpTotals[vpVaHi + 1] : -1;
      if (hiV >= loV && vpVaHi < binCount - 1) {
        vpVaHi += 1;
        vpVaAcc += vpTotals[vpVaHi];
      } else if (vpVaLo > 0) {
        vpVaLo -= 1;
        vpVaAcc += vpTotals[vpVaLo];
      } else break;
    }

    const tpoBins: string[][] = Array.from({ length: binCount }, () => []);
    if (vpCandles.length > 0) {
      const targetPeriods = Math.min(
        Math.max(Math.round(vpCandles.length / Math.max(Math.ceil(vpCandles.length / 24), 1)), 6),
        28,
      );
      const barsPerPeriod = Math.max(1, Math.ceil(vpCandles.length / targetPeriods));
      let periodIdx = 0;
      for (let start = 0; start < vpCandles.length; start += barsPerPeriod) {
        const chunk = vpCandles.slice(start, start + barsPerPeriod);
        let pLo = Number.POSITIVE_INFINITY;
        let pHi = Number.NEGATIVE_INFINITY;
        for (const bar of chunk) {
          pLo = Math.min(pLo, bar.l);
          pHi = Math.max(pHi, bar.h);
        }
        const loIdx = Math.max(0, Math.floor((pLo - minP) / binStep));
        const hiIdx = Math.min(binCount - 1, Math.floor((pHi - minP) / binStep));
        const letter = TPO_LETTERS[periodIdx % TPO_LETTERS.length];
        for (let bi = loIdx; bi <= hiIdx; bi++) {
          tpoBins[bi].push(letter);
        }
        periodIdx += 1;
      }
    }

    let tpoMaxCount = 1;
    let tpoPocIdx = 0;
    let tpoTotalCount = 0;
    for (let i = 0; i < binCount; i++) {
      const len = tpoBins[i].length;
      tpoTotalCount += len;
      if (len > tpoMaxCount) {
        tpoMaxCount = len;
        tpoPocIdx = i;
      }
    }

    const tpoTarget = tpoTotalCount * vpVaPct;
    let tpoVaLo = tpoPocIdx;
    let tpoVaHi = tpoPocIdx;
    let tpoVaAcc = tpoBins[tpoPocIdx].length;
    while (tpoVaAcc < tpoTarget && (tpoVaLo > 0 || tpoVaHi < binCount - 1)) {
      const loC = tpoVaLo > 0 ? tpoBins[tpoVaLo - 1].length : -1;
      const hiC = tpoVaHi < binCount - 1 ? tpoBins[tpoVaHi + 1].length : -1;
      if (hiC >= loC && tpoVaHi < binCount - 1) {
        tpoVaHi += 1;
        tpoVaAcc += tpoBins[tpoVaHi].length;
      } else if (tpoVaLo > 0) {
        tpoVaLo -= 1;
        tpoVaAcc += tpoBins[tpoVaLo].length;
      } else break;
    }

    const activeGexList = hasButterflySync
      ? [...(allow15mFeed ? liveGexContext.allDelayedRows : []), ...(allowDailyFeed ? liveGexContext.allStaticRows : [])]
      : liveGexContext.rows;
    const delayedSourceRows = hasButterflySync ? liveGexContext.allDelayedRows : liveGexContext.delayedRows;
    const staticSourceRows = hasButterflySync ? liveGexContext.allStaticRows : liveGexContext.staticRows;
    const effDelayedWalls = hasButterflySync ? liveGexContext.allDelayedWalls : liveGexContext.delayedWalls;
    const effStaticWalls = hasButterflySync ? liveGexContext.allStaticWalls : liveGexContext.staticWalls;

    const visibleGexRows = activeGexList.filter((r) => r.nq_strike >= minP && r.nq_strike <= maxP);
    const maxAbsGex = Math.max(...visibleGexRows.map((r) => Math.abs(r.gex)), 1);
    const maxAbsDex = Math.max(...visibleGexRows.map((r) => Math.abs(r.dex)), 1);

    // Derive median strike spacing across combined rows so GEX/DEX rejection bands stay anchored to real strike width
    const combinedStrikes = [...delayedSourceRows, ...staticSourceRows]
      .map((r) => r.nq_strike)
      .filter((v) => Number.isFinite(v) && v > 0);
    const sortedStrikes = Array.from(new Set(combinedStrikes)).sort((a, b) => a - b);
    const strikeGaps: number[] = [];
    for (let i = 1; i < sortedStrikes.length; i++) {
      const gap = sortedStrikes[i] - sortedStrikes[i - 1];
      if (gap > 1e-4) strikeGaps.push(gap);
    }
    strikeGaps.sort((a, b) => a - b);
    const spotBasis =
      !replayActive && liveSpot > 0
        ? liveSpot
        : vpSourceInfo.slice[vpSourceInfo.slice.length - 1]?.c ||
          activeCandles[activeCandles.length - 1]?.c ||
          0.5 * (minP + maxP);
    const gexStrikeStep =
      strikeGaps.length > 0
        ? strikeGaps[Math.floor(strikeGaps.length * 0.5)]
        : Math.max(spotBasis * 0.0022, binStep * 4, 2);

    const wallTol = Math.max(binStep * 0.55, spotBasis * 0.0005, 0.25);
    type RejectionZone = {
      rank: number;
      feedTag: '15M' | 'DAILY';
      strike: number;
      low: number;
      high: number;
      halfP: number;
      tag: string;
      kind: 'CW' | 'PW' | 'FLIP' | 'GEX' | 'DEX';
      gex: number;
      dex: number;
      priority: number;
      validStartMs: number;
      validEndMs: number;
      statusTag: 'TRADEABLE' | 'EXPIRING' | 'ABSORBED' | 'EXPIRED';
    };
    type RankedWallEntry = {
      rank: number;
      feedTag: '15M' | 'DAILY';
      row: GexStrikeRow;
      isCw: boolean;
      isPw: boolean;
    };

    const resolveWindowStatus = (matched: GexStrikeRow | null, startMs: number, endMs: number) => {
      let statusTag: 'TRADEABLE' | 'EXPIRING' | 'ABSORBED' | 'EXPIRED' = 'TRADEABLE';
      if (matched?.status === 'ABSORBED') {
        statusTag = 'ABSORBED';
      } else {
        const rem = endMs - liveGexContext.effectiveRefMs;
        if (rem <= 0) statusTag = 'EXPIRED';
        else if (rem <= 15 * 60_000) statusTag = 'EXPIRING';
      }
      return { validStartMs: startMs, validEndMs: endMs, statusTag };
    };

    // Rank ONLY genuinely large visible walls (#1 through #6 max) for a given feed ('15M' vs 'DAILY') & metric ('gex' vs 'dex')
    const selectLargeVisibleWalls = (
      sourceRows: GexStrikeRow[],
      metric: 'gex' | 'dex',
      feedTag: '15M' | 'DAILY',
      cwStrike: number | null,
      pwStrike: number | null,
      winStartMs: number,
      winEndMs: number,
    ): { zones: RejectionZone[]; rankedRows: RankedWallEntry[]; maxAbs: number } => {
      if (sourceRows.length === 0) return { zones: [], rankedRows: [], maxAbs: 1 };
      const getVal = (r: GexStrikeRow) => (metric === 'gex' ? r.gex : r.dex);
      const chainPeak = Math.max(...sourceRows.map((r) => Math.abs(getVal(r))), 1);
      const edgePad = Math.min(gexStrikeStep * 0.36, Math.max((maxP - minP) * 0.06, binStep * 2));
      const inView = sourceRows.filter((r) => r.nq_strike >= minP - edgePad && r.nq_strike <= maxP + edgePad);
      if (inView.length === 0) return { zones: [], rankedRows: [], maxAbs: 1 };

      const visPeak = Math.max(...inView.map((r) => Math.abs(getVal(r))), 1);
      // Threshold ensures only truly large walls appear (never micro-noise strikes when zoomed into a quiet pocket)
      const largeFloor = Math.max(visPeak * 0.2, chainPeak * 0.08);
      const minCenterSep = gexStrikeStep * 0.56;

      // Deduplicate close strikes keeping the highest |metric| magnitude
      const sortedAll = [...inView].sort((a, b) => Math.abs(getVal(b)) - Math.abs(getVal(a)));
      const deduped: GexStrikeRow[] = [];
      for (const cand of sortedAll) {
        const mag = Math.abs(getVal(cand));
        const isNamedWall =
          metric === 'gex' &&
          ((cwStrike !== null && Math.abs(cand.nq_strike - cwStrike) <= wallTol) ||
            (pwStrike !== null && Math.abs(cand.nq_strike - pwStrike) <= wallTol));
        if (!isNamedWall && mag < largeFloor) continue;
        if (deduped.some((existing) => Math.abs(existing.nq_strike - cand.nq_strike) < minCenterSep)) continue;
        deduped.push(cand);
        if (deduped.length >= 6) break;
      }

      const zones: RejectionZone[] = [];
      const rankedRows: RankedWallEntry[] = [];
      deduped.forEach((row, i) => {
        const rank = i + 1;
        const val = getVal(row);
        const rel = Math.abs(val) / visPeak;
        const isCw = metric === 'gex' && cwStrike !== null && Math.abs(row.nq_strike - cwStrike) <= wallTol;
        const isPw = metric === 'gex' && pwStrike !== null && Math.abs(row.nq_strike - pwStrike) <= wallTol;
        const halfP =
          metric === 'gex'
            ? Math.min(gexStrikeStep * 0.34, Math.max(gexStrikeStep * 0.2, gexStrikeStep * (0.18 + rel * 0.14)))
            : Math.min(gexStrikeStep * 0.3, Math.max(gexStrikeStep * 0.18, gexStrikeStep * (0.16 + rel * 0.12)));

        const tag =
          metric === 'gex'
            ? isCw
              ? `${feedTag} #${rank} CW`
              : isPw
                ? `${feedTag} #${rank} PW`
                : `${feedTag} #${rank} ${val >= 0 ? '+GEX' : '-GEX'}`
            : `${feedTag} #${rank} ${val >= 0 ? '+DEX' : '-DEX'}`;

        zones.push({
          rank,
          feedTag,
          strike: row.nq_strike,
          low: row.nq_strike - halfP,
          high: row.nq_strike + halfP,
          halfP,
          tag,
          kind: metric === 'gex' ? (isCw ? 'CW' : isPw ? 'PW' : 'GEX') : 'DEX',
          gex: row.gex,
          dex: row.dex,
          priority: 100 - i,
          ...resolveWindowStatus(row, winStartMs, winEndMs),
        });

        rankedRows.push({
          rank,
          feedTag,
          row,
          isCw,
          isPw,
        });
      });

      return { zones, rankedRows, maxAbs: visPeak };
    };

    // Return EVERY visible strike with non-zero exposure for a feed & metric (no top-6 cap, no floor drop)
    const selectAllVisibleLevels = (
      sourceRows: GexStrikeRow[],
      metric: 'gex' | 'dex',
      feedTag: '15M' | 'DAILY',
      cwStrike: number | null,
      pwStrike: number | null,
    ): { rows: RankedWallEntry[]; maxAbs: number } => {
      if (sourceRows.length === 0) return { rows: [], maxAbs: 1 };
      const getVal = (r: GexStrikeRow) => (metric === 'gex' ? r.gex : r.dex);
      const edgePad = Math.min(gexStrikeStep * 0.36, Math.max((maxP - minP) * 0.06, binStep * 2));
      const inView = sourceRows.filter(
        (r) =>
          r.nq_strike >= minP - edgePad &&
          r.nq_strike <= maxP + edgePad &&
          Number.isFinite(getVal(r)) &&
          Math.abs(getVal(r)) > 1e-6,
      );
      if (inView.length === 0) return { rows: [], maxAbs: 1 };

      const visPeak = Math.max(...inView.map((r) => Math.abs(getVal(r))), 1);
      const rankMap = new Map<GexStrikeRow, number>();
      [...inView]
        .sort((a, b) => Math.abs(getVal(b)) - Math.abs(getVal(a)))
        .forEach((row, idx) => rankMap.set(row, idx + 1));

      const rows: RankedWallEntry[] = inView
        .sort((a, b) => a.nq_strike - b.nq_strike)
        .map((row) => ({
          rank: rankMap.get(row) ?? 999,
          feedTag,
          row,
          isCw: metric === 'gex' && cwStrike !== null && Math.abs(row.nq_strike - cwStrike) <= wallTol,
          isPw: metric === 'gex' && pwStrike !== null && Math.abs(row.nq_strike - pwStrike) <= wallTol,
        }));

      return { rows, maxAbs: visPeak };
    };

    const gex15mSel = selectLargeVisibleWalls(
      delayedSourceRows,
      'gex',
      '15M',
      effDelayedWalls.cw,
      effDelayedWalls.pw,
      liveGexContext.delayedWindow.startMs,
      liveGexContext.delayedWindow.endMs,
    );
    const gexDailySel = selectLargeVisibleWalls(
      staticSourceRows,
      'gex',
      'DAILY',
      effStaticWalls.cw,
      effStaticWalls.pw,
      liveGexContext.staticWindow.startMs,
      liveGexContext.staticWindow.endMs,
    );
    const dex15mSel = selectLargeVisibleWalls(
      delayedSourceRows,
      'dex',
      '15M',
      effDelayedWalls.cw,
      effDelayedWalls.pw,
      liveGexContext.delayedWindow.startMs,
      liveGexContext.delayedWindow.endMs,
    );
    const dexDailySel = selectLargeVisibleWalls(
      staticSourceRows,
      'dex',
      'DAILY',
      effStaticWalls.cw,
      effStaticWalls.pw,
      liveGexContext.staticWindow.startMs,
      liveGexContext.staticWindow.endMs,
    );

    const allGex15mSel = selectAllVisibleLevels(
      liveGexContext.allDelayedRows,
      'gex',
      '15M',
      liveGexContext.allDelayedWalls.cw,
      liveGexContext.allDelayedWalls.pw,
    );
    const allGexDailySel = selectAllVisibleLevels(
      liveGexContext.allStaticRows,
      'gex',
      'DAILY',
      liveGexContext.allStaticWalls.cw,
      liveGexContext.allStaticWalls.pw,
    );
    const allDex15mSel = selectAllVisibleLevels(
      liveGexContext.allDelayedRows,
      'dex',
      '15M',
      liveGexContext.allDelayedWalls.cw,
      liveGexContext.allDelayedWalls.pw,
    );
    const allDexDailySel = selectAllVisibleLevels(
      liveGexContext.allStaticRows,
      'dex',
      'DAILY',
      liveGexContext.allStaticWalls.cw,
      liveGexContext.allStaticWalls.pw,
    );

    const gexOnlyZones: RejectionZone[] = [
      ...(effectiveGexDaily ? gexDailySel.zones : []),
      ...(effectiveGex15m ? gex15mSel.zones : []),
    ];
    const dexOnlyZones: RejectionZone[] = [
      ...(effectiveDexDaily ? dexDailySel.zones : []),
      ...(effectiveDex15m ? dex15mSel.zones : []),
    ];
    const gexRejectionZones = [...gexOnlyZones, ...dexOnlyZones];

    let maxAbsOfDelta = 1e-6;
    for (let i = 0; i < binCount; i++) {
      if (Math.abs(ofDeltaByBin[i]) > 0.01) {
        maxAbsOfDelta = Math.max(maxAbsOfDelta, Math.abs(ofDeltaByBin[i]));
      }
    }

    const vpPocPrice = minP + (vpPocIdx + 0.5) * binStep;
    const vpValPrice = minP + (vpVaLo + 0.5) * binStep;
    const vpVahPrice = minP + (vpVaHi + 0.5) * binStep;

    // Identify active wall zone SPOT is currently inside (visual highlight only, NO alerts)
    const activeSpotZones = gexRejectionZones.filter((z) => spotBasis > 0 && spotBasis >= z.low - wallTol && spotBasis <= z.high + wallTol);
    const activeSpotWallLabel = activeSpotZones.length > 0 ? activeSpotZones[0].tag : null;

    return {
      baseMinP: minP,
      binCount,
      binStep,
      vpBids,
      vpAsks,
      vpTotals,
      vpSum,
      vpMax,
      vpPocIdx,
      vpVaLo,
      vpVaHi,
      vpPocPrice,
      vpValPrice,
      vpVahPrice,
      tpoBins,
      tpoMaxCount,
      tpoPocIdx,
      tpoVaLo,
      tpoVaHi,
      ofDeltaByBin,
      maxAbsOfDelta,
      visibleGexRows,
      maxAbsGex: Math.max(maxAbsGex, gex15mSel.maxAbs, gexDailySel.maxAbs, 1),
      maxAbsDex: Math.max(maxAbsDex, dex15mSel.maxAbs, dexDailySel.maxAbs, 1),
      gexStrikeStep,
      wallTol,
      gex15mZones: gex15mSel.zones,
      gexDailyZones: gexDailySel.zones,
      dex15mZones: dex15mSel.zones,
      dexDailyZones: dexDailySel.zones,
      gex15mRows: gex15mSel.rankedRows,
      gexDailyRows: gexDailySel.rankedRows,
      dex15mRows: dex15mSel.rankedRows,
      dexDailyRows: dexDailySel.rankedRows,
      allGex15mRows: allGex15mSel.rows,
      allGexDailyRows: allGexDailySel.rows,
      allDex15mRows: allDex15mSel.rows,
      allDexDailyRows: allDexDailySel.rows,
      gexOnlyZones,
      dexOnlyZones,
      gexRejectionZones,
      activeSpotWallLabel,
    };
  }, [
    vpSourceInfo.slice,
    chartStats,
    liveGexContext,
    vpBins,
    vpVaPct,
    liveSpot,
    replayActive,
    activeCandles,
    hasButterflySync,
    allow15mFeed,
    allowDailyFeed,
    effectiveGex15m,
    effectiveGexDaily,
    effectiveDex15m,
    effectiveDexDaily,
  ]);

  // Independent price-aligned butterfly clouds (each wing owns its own rows, medianStrikeStep, and maxAbs so one cloud can never squash or misalign the other)
  const activeCandlesRef = useRef<OrderflowCandle[]>(activeCandles);
  activeCandlesRef.current = activeCandles;
  const hasCurrentDayVpSlot = useMemo(
    () =>
      Boolean(
        showGexDeltaCol &&
          gexVisible &&
          activeButterflyPair &&
          ([0, 1, 2] as const).some(
            (s) =>
              activeButterflyPair[s] === 'volume_delta' &&
              vpButterflyTfs[s]?.unit === 'current_day' &&
              vpPickerState[s]?.step === 'done',
          ),
      ),
    [showGexDeltaCol, gexVisible, activeButterflyPair, vpButterflyTfs, vpPickerState],
  );
  useEffect(() => {
    if (!hasCurrentDayVpSlot || replayActive) return;
    const id = window.setInterval(() => {
      const list = activeCandlesRef.current;
      const tail = list.length > 0 ? list[list.length - 1] : null;
      const sig = `${list.length}|${tail?.t ?? 0}|${tail?.h ?? 0}|${tail?.l ?? 0}|${tail?.c ?? 0}|${tail?.v ?? 0}|${tail?.delta ?? 0}|${tail?.levels?.length ?? 0}|${liveSpotRef.current}`;
      if (sig !== vpLastLiveSigRef.current) {
        vpLastLiveSigRef.current = sig;
        setVpLiveTick((v) => (v + 1) & 0xffffff);
      }
    }, 1);
    return () => window.clearInterval(id);
  }, [hasCurrentDayVpSlot, replayActive]);

  const chartButterflyGrid = useMemo(() => {
    if (!activeButterflyPair) return null;
    const SCALE_WINDOW_ROWS = 45;
    const spotRef =
      liveGexContext.curSpot > 0
        ? liveGexContext.curSpot
        : !replayActive && liveSpot > 0
          ? liveSpot
          : activeCandles[activeCandles.length - 1]?.c || 0;
    const wallTol = sideProfiles.wallTol;

    const buildGreekWing = (id: ButterflyCloudId | null) => {
      if (!id || id === 'volume_delta') return null;
      const meta = getButterflyCloudMeta(id);
      const rawRows = meta.feed === 'daily' ? liveGexContext.allStaticRows : liveGexContext.allDelayedRows;
      const walls = meta.feed === 'daily' ? liveGexContext.allStaticWalls : liveGexContext.allDelayedWalls;
      const metric = meta.metric as 'gex' | 'dex';
      const byStrikeKey = new Map<number, { strikeKey: number; strike: number; nqStrike: number; row: GexStrikeRow; isKey: boolean }>();
      for (const r of rawRows) {
        if (!Number.isFinite(r.strike) || !Number.isFinite(r.nq_strike)) continue;
        const net = metric === 'gex' ? r.gex : r.dex;
        const putV = metric === 'gex' ? (typeof r.put_gex === 'number' ? r.put_gex : 0) : (typeof r.put_dex === 'number' ? r.put_dex : 0);
        const callV = metric === 'gex' ? (typeof r.call_gex === 'number' ? r.call_gex : 0) : (typeof r.call_dex === 'number' ? r.call_dex : 0);
        if (!Number.isFinite(net) || (Math.abs(net) < 1e-6 && Math.abs(putV) < 1e-6 && Math.abs(callV) < 1e-6)) continue;
        const strikeKey = Math.round(r.strike * 100);
        const isKey =
          (walls.cw !== null && Math.abs(r.nq_strike - walls.cw) <= wallTol) ||
          (walls.pw !== null && Math.abs(r.nq_strike - walls.pw) <= wallTol);
        byStrikeKey.set(strikeKey, { strikeKey, strike: r.strike, nqStrike: r.nq_strike, row: r, isKey });
      }
      const rows = [...byStrikeKey.values()].sort((a, b) => b.nqStrike - a.nqStrike);
      if (rows.length === 0) return null;

      let spotKey = -1;
      if (spotRef > 0) {
        let best = rows[0];
        let bestD = Math.abs(best.nqStrike - spotRef);
        for (const item of rows) {
          const d = Math.abs(item.nqStrike - spotRef);
          if (d < bestD) {
            bestD = d;
            best = item;
          }
        }
        spotKey = best.strikeKey;
      }

      const scaleRows =
        spotRef > 0 && rows.length > SCALE_WINDOW_ROWS
          ? [...rows]
              .sort((a, b) => {
                if (a.isKey !== b.isKey) return a.isKey ? -1 : 1;
                return Math.abs(a.nqStrike - spotRef) - Math.abs(b.nqStrike - spotRef);
              })
              .slice(0, SCALE_WINDOW_ROWS)
          : rows;

      let maxAbs = 1;
      for (const item of scaleRows) {
        const r = item.row;
        const putV = metric === 'gex' ? (typeof r.put_gex === 'number' ? r.put_gex : null) : (typeof r.put_dex === 'number' ? r.put_dex : null);
        const callV = metric === 'gex' ? (typeof r.call_gex === 'number' ? r.call_gex : null) : (typeof r.call_dex === 'number' ? r.call_dex : null);
        const netV = metric === 'gex' ? r.gex : r.dex;
        if (putV !== null) maxAbs = Math.max(maxAbs, Math.abs(putV));
        if (callV !== null) maxAbs = Math.max(maxAbs, Math.abs(callV));
        maxAbs = Math.max(maxAbs, Math.abs(netV));
      }
      maxAbs *= 1.02;

      const stepDiffs: number[] = [];
      for (let i = 1; i < rows.length; i++) {
        const diff = rows[i - 1].nqStrike - rows[i].nqStrike;
        if (diff > 0.05) stepDiffs.push(diff);
      }
      stepDiffs.sort((a, b) => a - b);
      const medianStrikeStep = Math.max(
        stepDiffs.length > 0 ? stepDiffs[Math.floor(stepDiffs.length * 0.5)] : sideProfiles.gexStrikeStep,
        0.05,
      );

      const flipTol = Math.max(medianStrikeStep * 0.25, spotRef * 0.002, 0.5);
      let flipKey = -1;
      if (walls.flip !== null) {
        let best = rows[0];
        let bestD = Math.abs(best.nqStrike - walls.flip);
        for (const item of rows) {
          const d = Math.abs(item.nqStrike - walls.flip);
          if (d < bestD) {
            bestD = d;
            best = item;
          }
        }
        if (bestD <= Math.max(flipTol, spotRef * 0.03)) flipKey = best.strikeKey;
      }

      let peakPosDexKey = -1;
      let peakNegDexKey = -1;
      if (metric === 'dex') {
        let bestPos = 0;
        let bestNeg = 0;
        for (const item of rows) {
          if (!Number.isFinite(item.row.dex)) continue;
          if (item.row.dex > bestPos) {
            bestPos = item.row.dex;
            peakPosDexKey = item.strikeKey;
          }
          if (item.row.dex < bestNeg) {
            bestNeg = item.row.dex;
            peakNegDexKey = item.strikeKey;
          }
        }
      }

      return {
        kind: 'greek' as const,
        id,
        meta,
        walls,
        rows,
        spotKey,
        flipKey,
        peakPosDexKey,
        peakNegDexKey,
        maxAbs,
        medianStrikeStep,
      };
    };

    const buildVpWing = (slotIdx: 0 | 1 | 2) => {
      const tf = vpButterflyTfs[slotIdx];
      const picker = vpPickerState[slotIdx];
      const meta = getButterflyCloudMeta('volume_delta');
      if (!tf || (picker && picker.step !== 'done') || activeCandles.length === 0) {
        return {
          kind: 'vp' as const,
          id: 'volume_delta' as const,
          meta,
          ready: false as const,
          tf,
          tfLabel: formatVpButterflyTf(tf),
          rows: [] as Array<{ price: number; vol: number; delta: number; posDelta: number; negDelta: number; isPoc: boolean; inVa: boolean; binIdx: number }>,
          maxVol: 1,
          maxAbsDelta: 1,
          maxSideDelta: 1,
          binStep: 1,
          minP: 0,
          maxP: 0,
          startTs: 0,
          endTs: 0,
          candleCount: 0,
        };
      }
      let slice: OrderflowCandle[];
      let resolvedDayLabel = formatVpButterflyTf(tf);
      let needsOlderForDay = false;
      const calKeyOf = (ts: number) => {
        const zp = getZoneParts(ts, activeTz);
        return `${zp.year}-${String(zp.monthIdx + 1).padStart(2, '0')}-${String(zp.day).padStart(2, '0')}`;
      };
      const fmtUtcKey = (d: Date) =>
        `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
      const shortLabelOfKey = (key: string) => {
        const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        const [, mStr, dStr] = key.split('-');
        const m = Number(mStr) - 1;
        const d = Number(dStr);
        return `${months[m] ?? ''} ${d}`;
      };

      const refTs = activeCandles[activeCandles.length - 1].t;
      const refParts = getZoneParts(refTs, activeTz);
      const refKey = `${refParts.year}-${String(refParts.monthIdx + 1).padStart(2, '0')}-${String(refParts.day).padStart(2, '0')}`;
      const oldestKey = calKeyOf(activeCandles[0].t);

      if (tf.unit === 'current_day') {
        slice = activeCandles.filter((c) => calKeyOf(c.t) === refKey);
        resolvedDayLabel = shortLabelOfKey(refKey);
        if (oldestKey >= refKey) needsOlderForDay = true;
      } else if (tf.unit === 'previous_day') {
        const prevKey = fmtUtcKey(new Date(Date.UTC(refParts.year, refParts.monthIdx, refParts.day - 1)));
        const exactPrev = activeCandles.filter((c) => calKeyOf(c.t) === prevKey);
        if (exactPrev.length > 0) {
          slice = exactPrev;
          resolvedDayLabel = shortLabelOfKey(prevKey);
          if (oldestKey >= prevKey) needsOlderForDay = true;
        } else if (oldestKey >= prevKey) {
          slice = [];
          resolvedDayLabel = shortLabelOfKey(prevKey);
          needsOlderForDay = true;
        } else {
          // Weekend/holiday fallback only after archive extends past prevKey
          let fallbackKey: string | null = null;
          for (let i = activeCandles.length - 1; i >= 0; i--) {
            const k = calKeyOf(activeCandles[i].t);
            if (k < refKey) {
              fallbackKey = k;
              break;
            }
          }
          slice = fallbackKey ? activeCandles.filter((c) => calKeyOf(c.t) === fallbackKey) : [];
          resolvedDayLabel = fallbackKey ? shortLabelOfKey(fallbackKey) : shortLabelOfKey(prevKey);
        }
      } else if (tf.unit === 'daily' || tf.unit === 'weekly' || tf.unit === 'monthly') {
        // Exact inclusive calendar window ending on refKey (e.g. 2 days on Dec 24 = Dec 23 + Dec 24 only, never Dec 22)
        const startDateUtc =
          tf.unit === 'daily'
            ? new Date(Date.UTC(refParts.year, refParts.monthIdx, refParts.day - (tf.value - 1)))
            : tf.unit === 'weekly'
              ? new Date(Date.UTC(refParts.year, refParts.monthIdx, refParts.day - (tf.value * 7 - 1)))
              : new Date(Date.UTC(refParts.year, refParts.monthIdx - tf.value, refParts.day + 1));
        const startKey = fmtUtcKey(startDateUtc);
        slice = activeCandles.filter((c) => {
          const k = calKeyOf(c.t);
          return k >= startKey && k <= refKey;
        });
        if (oldestKey >= startKey) needsOlderForDay = true;
        resolvedDayLabel =
          tf.unit === 'daily' && tf.value === 1
            ? shortLabelOfKey(refKey)
            : `${formatVpButterflyTf(tf)} (${shortLabelOfKey(startKey)}–${shortLabelOfKey(refKey)})`;
      } else {
        // Exact rolling N-hour window strictly (refTs - N*1h, refTs]
        const winStart = refTs - vpTimeframeToMs(tf);
        slice = activeCandles.filter((c) => c.t > winStart && c.t <= refTs);
        if (activeCandles[0].t > winStart) needsOlderForDay = true;
        resolvedDayLabel = formatVpButterflyTf(tf);
      }
      if (slice.length === 0) {
        return {
          kind: 'vp' as const,
          id: 'volume_delta' as const,
          meta,
          ready: false as const,
          needsOlderForDay,
          tf,
          tfLabel: resolvedDayLabel,
          rows: [] as Array<{ price: number; vol: number; delta: number; posDelta: number; negDelta: number; isPoc: boolean; inVa: boolean; binIdx: number }>,
          maxVol: 1,
          maxAbsDelta: 1,
          maxSideDelta: 1,
          binStep: 1,
          minP: 0,
          maxP: 0,
          startTs: 0,
          endTs: 0,
          candleCount: 0,
        };
      }
      let minP = Number.POSITIVE_INFINITY;
      let maxP = Number.NEGATIVE_INFINITY;
      for (const c of slice) {
        if (Number.isFinite(c.l) && c.l < minP) minP = c.l;
        if (Number.isFinite(c.h) && c.h > maxP) maxP = c.h;
      }
      if (!Number.isFinite(minP) || !Number.isFinite(maxP) || maxP <= minP) {
        minP = slice[slice.length - 1].c - 1;
        maxP = slice[slice.length - 1].c + 1;
      }
      const numBins = Math.min(68, Math.max(28, Math.round(Math.sqrt(slice.length) * 4)));
      const span = Math.max(maxP - minP, 1e-6);
      const binStep = span / numBins;
      const volArr = new Float64Array(numBins);
      const deltaArr = new Float64Array(numBins);
      const posDeltaArr = new Float64Array(numBins);
      const negDeltaArr = new Float64Array(numBins);

      for (const c of slice) {
        const div = getUnitDivisor(c);
        if (c.levels && c.levels.length > 0) {
          for (const lv of c.levels) {
            if (!Number.isFinite(lv.price)) continue;
            const bi = Math.max(0, Math.min(numBins - 1, Math.floor((lv.price - minP) / binStep)));
            const lvVolRaw = Number.isFinite(lv.totalVol)
              ? Math.max(0, lv.totalVol)
              : Math.max(0, (lv.bidVol || 0) + (lv.askVol || 0));
            const lvDeltaRaw = Number.isFinite(lv.delta) ? lv.delta : (lv.askVol || 0) - (lv.bidVol || 0);
            const rawAsk = Number.isFinite(lv.askVol) ? Math.max(0, lv.askVol) : 0;
            const rawBid = Number.isFinite(lv.bidVol) ? Math.max(0, lv.bidVol) : 0;
            const hasSides = rawAsk > 0 || rawBid > 0;
            const lvPos = (hasSides ? rawAsk : Math.max(0, (lvVolRaw + lvDeltaRaw) * 0.5)) / div;
            const lvNeg = (hasSides ? rawBid : Math.max(0, (lvVolRaw - lvDeltaRaw) * 0.5)) / div;
            const lvVol = hasSides ? lvPos + lvNeg : lvVolRaw / div;
            volArr[bi] += lvVol;
            deltaArr[bi] += lvPos - lvNeg;
            posDeltaArr[bi] += lvPos;
            negDeltaArr[bi] += lvNeg;
          }
        } else {
          const loB = Math.max(0, Math.min(numBins - 1, Math.floor((c.l - minP) / binStep)));
          const hiB = Math.max(loB, Math.min(numBins - 1, Math.floor((c.h - minP) / binStep)));
          const count = hiB - loB + 1;
          const vTotal = Math.max(0, c.v || 0) / div;
          const dTotal = (Number.isFinite(c.delta) ? c.delta : c.c >= c.o ? c.v || 0 : -(c.v || 0)) / div;
          const vPart = vTotal / count;
          const posPart = Math.max(0, Math.min(vTotal, (vTotal + dTotal) * 0.5)) / count;
          const negPart = Math.max(0, Math.min(vTotal, (vTotal - dTotal) * 0.5)) / count;
          const dPart = posPart - negPart;
          for (let bi = loB; bi <= hiB; bi++) {
            volArr[bi] += vPart;
            deltaArr[bi] += dPart;
            posDeltaArr[bi] += posPart;
            negDeltaArr[bi] += negPart;
          }
        }
      }

      let totalVol = 0;
      let maxVol = 0;
      let maxAbsDelta = 0;
      let maxSideDelta = 0;
      let pocIdx = 0;
      for (let bi = 0; bi < numBins; bi++) {
        totalVol += volArr[bi];
        if (volArr[bi] > maxVol) {
          maxVol = volArr[bi];
          pocIdx = bi;
        }
        const ad = Math.abs(deltaArr[bi]);
        if (ad > maxAbsDelta) maxAbsDelta = ad;
        const sideSum = posDeltaArr[bi] + negDeltaArr[bi];
        if (sideSum > maxSideDelta) maxSideDelta = sideSum;
      }

      // 70% value area expanding outward from POC
      let vaLo = pocIdx;
      let vaHi = pocIdx;
      let accVol = volArr[pocIdx];
      const vaTarget = totalVol * 0.7;
      while (accVol < vaTarget && (vaLo > 0 || vaHi < numBins - 1)) {
        const up = vaHi < numBins - 1 ? volArr[vaHi + 1] : -1;
        const dn = vaLo > 0 ? volArr[vaLo - 1] : -1;
        if (up >= dn && vaHi < numBins - 1) {
          vaHi++;
          accVol += volArr[vaHi];
        } else if (vaLo > 0) {
          vaLo--;
          accVol += volArr[vaLo];
        } else {
          break;
        }
      }

      const rows = Array.from({ length: numBins }, (_, bi) => ({
        binIdx: bi,
        price: minP + (bi + 0.5) * binStep,
        vol: volArr[bi],
        delta: deltaArr[bi],
        posDelta: posDeltaArr[bi],
        negDelta: negDeltaArr[bi],
        isPoc: bi === pocIdx,
        inVa: bi >= vaLo && bi <= vaHi,
      }));

      return {
        kind: 'vp' as const,
        id: 'volume_delta' as const,
        meta,
        ready: true as const,
        needsOlderForDay,
        tf,
        tfLabel: resolvedDayLabel,
        rows,
        maxVol: Math.max(maxVol, 1e-6),
        maxAbsDelta: Math.max(maxAbsDelta, 1e-6),
        maxSideDelta: Math.max(maxSideDelta, 1e-6),
        binStep,
        minP,
        maxP,
        startTs: slice[0].t,
        endTs: slice[slice.length - 1].t,
        candleCount: slice.length,
      };
    };

    const buildSlot = (slotIdx: 0 | 1 | 2) => {
      const id = activeButterflyPair[slotIdx];
      if (!id || id === 'none') return null;
      return id === 'volume_delta' ? buildVpWing(slotIdx) : buildGreekWing(id);
    };

    const w0 = buildSlot(0);
    const w1 = buildSlot(1);
    const w2 = buildSlot(2);
    if (!w0 && !w1 && !w2) return null;

    return {
      spotRef,
      wallTol,
      w0,
      w1,
      w2,
      wings: [w0, w1, w2] as const,
    };
  }, [
    activeButterflyPair,
    vpButterflyTfs,
    vpPickerState,
    vpLiveTick,
    activeTz,
    liveGexContext.curSpot,
    liveGexContext.allDelayedRows,
    liveGexContext.allStaticRows,
    liveGexContext.allDelayedWalls,
    liveGexContext.allStaticWalls,
    liveSpot,
    replayActive,
    activeCandles,
    sideProfiles.gexStrikeStep,
    sideProfiles.wallTol,
  ]);

  // Auto-fetch older candles when Previous Day (or full Current Day) isn't covered yet by activeCandles
  const vpOlderFetchCountRef = useRef<{ key: string; count: number; lastOldest: number; lastAt: number }>({
    key: '',
    count: 0,
    lastOldest: 0,
    lastAt: 0,
  });
  useEffect(() => {
    if (!showGexDeltaCol || !gexVisible || !chartButterflyGrid || activeCandles.length === 0) return;
    if (isLoadingOlder || !onNeedOlderHistoryRef.current) return;
    const needWing = ([0, 1, 2] as const)
      .map((s) => chartButterflyGrid.wings[s])
      .find((w) => w && w.kind === 'vp' && (w as { needsOlderForDay?: boolean }).needsOlderForDay);
    if (!needWing) return;
    const tfKey = vpButterflyTfs.map((t) => (t ? `${t.unit}:${t.value}` : 'none')).join(',');
    const fetchKey = `${symbol}:${timeframe}:${activeTz}:${activeButterflyPair?.join(',')}:${tfKey}`;
    const oldestTs = activeCandles[0].t;
    const now = Date.now();
    const st = vpOlderFetchCountRef.current;
    if (st.key !== fetchKey) {
      st.key = fetchKey;
      st.count = 0;
      st.lastOldest = 0;
      st.lastAt = 0;
    }
    if (st.count >= 6) return;
    if (st.lastOldest === oldestTs && now - st.lastAt < 4000) return;
    if (now - st.lastAt < 1200) return;
    st.count += 1;
    st.lastOldest = oldestTs;
    st.lastAt = now;
    onNeedOlderHistoryRef.current(oldestTs);
  }, [showGexDeltaCol, gexVisible, chartButterflyGrid, activeCandles, isLoadingOlder, symbol, timeframe, activeTz, activeButterflyPair, vpButterflyTfs]);

  // Smooth zoom intensity [0..1] based on candle zoom + visible GEX strikes
  const zoomBoost = useMemo(() => {
    const candleZoom = Math.max(0, Math.min(1, (84 - candleLimit) / 68));
    const strikeZoom =
      sideProfiles.visibleGexRows.length > 0
        ? Math.max(0, Math.min(1, (10 - sideProfiles.visibleGexRows.length) / 8))
        : 0;
    return Math.max(candleZoom, strikeZoom);
  }, [candleLimit, sideProfiles.visibleGexRows.length]);

  const getLayout = useCallback(
    (totalW: number) => {
      const compactCols = totalW < 920;
      const padLeft = LEFT_PRICE_W;
      const priceAxisW = compactCols ? 68 : 76;
      const padTop = PAD_TOP;
      const summaryRowsCount = 4;
      const summaryRowH = 19;
      const cvdPaneH = showCvdPane && cvdVisible ? 82 : 0;
      const rsiPaneH = rsiCfg.enabled && rsiCfg.visible ? 72 : 0;
      const overlaySubPaneH = overlaySeries.some((s) => s.pane === 'sub' && s.points.length > 0) ? 66 : 0;
      const footerH = summaryRowsCount * summaryRowH + TIME_STRIP_H;
      const plotW = Math.max(totalW - padLeft - priceAxisW, 280);
      const priceAxisX = padLeft + plotW;

      // Full-width chart plot (floating overlays hover directly over the canvas without stealing column space)
      const candleLeft = padLeft;
      const candleRight = priceAxisX;
      const candleW = plotW;

      // Fixed Range VP renders cleanly inside user-drawn time range
      const ofWingW = 0;
      const vpWingW = 0;
      const vpOfZeroX = padLeft + 4;

      // Right-Edge Resting Orders flush next to Price Axis (right beside price labels), then optional TPO & up to 3 Butterfly Clouds
      const domEdgeW = effectiveDomActive && plotW > 360 ? domCfg.maxWidthPx : 0;
      const domRight = priceAxisX;
      const domLeft = domRight - domEdgeW;
      const tpoInnerMaxW = showTpoCol && plotW > 540 ? Math.min(64, Math.round(plotW * 0.075)) : 0;

      const canShowWings = showGexDeltaCol && gexVisible && plotW > 380 && Boolean(activeButterflyPair);
      const activeSlots: Array<0 | 1 | 2> = canShowWings
        ? ([0, 1, 2] as const).filter((i) => activeButterflyPair![i] !== 'none')
        : [];
      const activeWingCount = activeSlots.length;

      // Compact butterfly cluster: tight spacing and slimmer wings to keep candles roomy
      const gapBeforeSlot = (slotIdx: 0 | 1 | 2) => {
        const isVp = activeButterflyPair?.[slotIdx] === 'volume_delta';
        if (isVp) return plotW >= 820 ? 10 : 6;
        if (activeWingCount >= 3) return plotW >= 1080 ? 28 : plotW >= 820 ? 20 : 10;
        return plotW >= 920 ? 32 : plotW >= 700 ? 22 : 10;
      };
      let totalGapW = 0;
      for (let i = 1; i < activeSlots.length; i++) {
        totalGapW += gapBeforeSlot(activeSlots[i]);
      }

      const budgetRatio = activeWingCount >= 3 ? 0.44 : activeWingCount === 2 ? 0.36 : 0.24;
      const maxSingleWingW =
        activeWingCount > 0
          ? Math.min(
              activeWingCount >= 3 ? 148 : 185,
              Math.floor((plotW * budgetRatio - totalGapW) / activeWingCount),
            )
          : 0;
      const minSingleWingW = Math.min(activeWingCount >= 3 ? 52 : 60, Math.max(0, maxSingleWingW));
      const baseTargetW = Math.round(plotW * ((activeWingCount >= 3 ? 0.1 : 0.118) + zoomBoost * 0.02));
      const wingTargetW =
        activeWingCount > 0 ? Math.max(minSingleWingW, Math.min(maxSingleWingW, baseTargetW)) : 0;

      const rightAnchorEdge = domLeft - tpoInnerMaxW - 6;
      const wingWidths: [number, number, number] = [0, 0, 0];
      const wingZeros: [number, number, number] = [rightAnchorEdge, rightAnchorEdge, rightAnchorEdge];
      let cursorRight = rightAnchorEdge;
      for (let i = activeSlots.length - 1; i >= 0; i--) {
        const s = activeSlots[i];
        wingWidths[s] = wingTargetW;
        wingZeros[s] = cursorRight - wingTargetW * 0.5;
        cursorRight = wingZeros[s] - wingTargetW * 0.5;
        if (i > 0) {
          cursorRight -= gapBeforeSlot(s);
        }
      }

      const gexWingW = wingWidths[0];
      const dexWingW = wingWidths[1];
      const vpCloudWingW = wingWidths[2];
      const gexZeroX = wingZeros[0];
      const dexZeroX = wingZeros[1];
      const vpCloudZeroX = wingZeros[2];
      const gexDexZeroX = gexWingW > 0 ? gexZeroX : dexWingW > 0 ? dexZeroX : vpCloudZeroX;

      return {
        padLeft,
        padTop,
        summaryRowsCount,
        summaryRowH,
        cvdPaneH,
        rsiPaneH,
        overlaySubPaneH,
        footerH,
        plotW,
        priceAxisX,
        priceAxisW,
        vpWingW,
        ofWingW,
        vpOfZeroX,
        tpoInnerMaxW,
        domEdgeW,
        domLeft,
        domRight,
        gexWingW,
        dexWingW,
        vpCloudWingW,
        gexZeroX,
        dexZeroX,
        vpCloudZeroX,
        wingWidths,
        wingZeros,
        gexDexZeroX,
        candleLeft,
        candleRight,
        candleW,
      };
    },
    [
      showTpoCol,
      effectiveDomActive,
      domCfg.maxWidthPx,
      showGexDeltaCol,
      gexVisible,
      activeButterflyPair,
      effectiveShowGex,
      effectiveShowDex,
      showCvdPane,
      cvdVisible,
      rsiCfg.enabled,
      rsiCfg.visible,
      overlaySeries,
      zoomBoost,
    ],
  );

  // Smooth mouse wheel X-zoom (up to 900 bars) or Y-zoom when hovering Left/Right Price Axis or holding Shift
  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const layout = getLayout(rect.width);

      if (e.shiftKey || x <= LEFT_PRICE_W || (x >= layout.priceAxisX && x <= layout.priceAxisX + layout.priceAxisW)) {
        const stats = chartStatsRef.current;
        const curSpan = Math.max(stats.maxP - stats.minP, 1e-6);
        const curCenter = 0.5 * (stats.maxP + stats.minP);
        const factor = e.deltaY < 0 ? 0.86 : 1.16;
        setAutoFitY(false);
        setYCenterOverride(curCenter);
        setYSpanOverride(Math.max(curSpan * factor, curCenter * 0.0004));
        return;
      }

      if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && Math.abs(e.deltaX) > 1.5) {
        const slotsCount = Math.max(1, Math.min(candlesLenRef.current || 1, candleLimitRef.current));
        const colW = layout.candleW / slotsCount;
        const stepBars = e.deltaX / Math.max(colW, 12);
        const minPan = -Math.max(12, Math.round(slotsCount * 0.9));
        const maxPan = Math.max(0, candlesLenRef.current - slotsCount);
        setPanBars((prev) => Math.min(Math.max(prev - stepBars, minPan), maxPan));
        return;
      }

      const cur = candleLimitRef.current;
      if (e.deltaY > 0) {
        const next = Math.min(900, Math.max(cur + 4, Math.round(cur * 1.2)));
        if (next !== cur) onCandleLimitChangeRef.current(next);
      } else if (e.deltaY < 0) {
        const next = Math.max(8, Math.min(cur - 2, Math.round(cur * 0.84)));
        if (next !== cur) onCandleLimitChangeRef.current(next);
      }
    };
    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [getLayout]);

  const makeCoordHelpers = useCallback(
    (layout: ReturnType<typeof getLayout>, plotH: number) => {
      const vis = visibleWindow.slice;
      const slotsCount = visibleWindow.slotsCount;
      const colW = layout.candleW / Math.max(slotsCount, 1);
      const minP = chartStats.minP;
      const maxP = chartStats.maxP;
      const spanP = Math.max(maxP - minP, 1e-6);
      const fShift = visibleWindow.firstBarSlot + 0.5;

      const priceToY = (p: number) => layout.padTop + ((maxP - p) / spanP) * plotH;
      const yToPrice = (y: number) => maxP - ((y - layout.padTop) / plotH) * spanP;

      const xToTs = (x: number): number => {
        if (!vis.length) {
          const fallbackLast = activeCandles[activeCandles.length - 1];
          if (!fallbackLast) return Date.now();
          const lastSlot = activeCandles.length - 1 - visibleWindow.leftEdgeIndex + 0.5;
          const cursorSlot = (x - layout.candleLeft) / Math.max(colW, 1);
          return fallbackLast.t + (cursorSlot - lastSlot) * barStepMs;
        }
        const fIdx = (x - layout.candleLeft) / Math.max(colW, 1) - fShift;
        if (fIdx <= 0) return vis[0].t + fIdx * barStepMs;
        if (fIdx >= vis.length - 1) return vis[vis.length - 1].t + (fIdx - (vis.length - 1)) * barStepMs;
        const lo = Math.floor(fIdx);
        const hi = Math.min(vis.length - 1, lo + 1);
        const frac = fIdx - lo;
        return vis[lo].t + (vis[hi].t - vis[lo].t) * frac;
      };

      const tsToX = (ts: number): number => {
        if (!vis.length) {
          const fallbackLast = activeCandles[activeCandles.length - 1];
          if (!fallbackLast) return layout.candleLeft;
          const offsetBars = (ts - fallbackLast.t) / Math.max(barStepMs, 1);
          return layout.candleLeft + (activeCandles.length - 1 - visibleWindow.leftEdgeIndex + offsetBars + 0.5) * colW;
        }
        if (ts <= vis[0].t) {
          const offsetBars = (ts - vis[0].t) / Math.max(barStepMs, 1);
          return layout.candleLeft + (offsetBars + fShift) * colW;
        }
        const lastIdx = vis.length - 1;
        if (ts >= vis[lastIdx].t) {
          const offsetBars = (ts - vis[lastIdx].t) / Math.max(barStepMs, 1);
          return layout.candleLeft + (lastIdx + offsetBars + fShift) * colW;
        }
        let lo = 0;
        let hi = lastIdx;
        while (lo + 1 < hi) {
          const mid = (lo + hi) >> 1;
          if (vis[mid].t <= ts) lo = mid;
          else hi = mid;
        }
        const dt = Math.max(vis[hi].t - vis[lo].t, 1);
        const frac = (ts - vis[lo].t) / dt;
        return layout.candleLeft + (lo + frac + fShift) * colW;
      };

      return { colW, priceToY, yToPrice, xToTs, tsToX };
    },
    [visibleWindow, activeCandles, chartStats, barStepMs],
  );

  // Magnetic snap helper: snaps Y to nearest candle OHLC or visible GEX/DEX strike within ~16px, and X to candle center
  const applyMagnetSnap = useCallback(
    (
      rawX: number,
      rawY: number,
      layout: ReturnType<typeof getLayout>,
      plotH: number,
      forceMagnet: boolean,
    ): { x: number; y: number; ts: number; price: number; snapped: boolean } => {
      const { priceToY, yToPrice, xToTs, tsToX } = makeCoordHelpers(layout, plotH);
      const active = forceMagnet || magnetEnabled;
      const baseTs = xToTs(rawX);
      const basePrice = yToPrice(rawY);
      if (!active) return { x: rawX, y: rawY, ts: baseTs, price: basePrice, snapped: false };

      const vis = visibleWindow.slice;
      let bestPrice = basePrice;
      let bestY = rawY;
      let bestDistY = 16;
      let bestTs = baseTs;
      let bestX = rawX;
      let snapped = false;

      if (vis.length > 0) {
        let bestCandleDistX = Number.POSITIVE_INFINITY;
        let nearCandle: OrderflowCandle | null = null;
        for (const c of vis) {
          const cx = tsToX(c.t);
          const dx = Math.abs(cx - rawX);
          if (dx < bestCandleDistX) {
            bestCandleDistX = dx;
            nearCandle = c;
          }
        }
        if (nearCandle && bestCandleDistX <= Math.max(layout.candleW / Math.max(visibleWindow.slotsCount, 1), 28)) {
          bestTs = nearCandle.t;
          bestX = tsToX(nearCandle.t);
          const anchors = [nearCandle.o, nearCandle.h, nearCandle.l, nearCandle.c];
          for (const ap of anchors) {
            const ay = priceToY(ap);
            const dy = Math.abs(ay - rawY);
            if (dy < bestDistY) {
              bestDistY = dy;
              bestPrice = ap;
              bestY = ay;
              snapped = true;
            }
          }
        }
      }

      for (const r of sideProfiles.visibleGexRows) {
        const sy = priceToY(r.nq_strike);
        const dy = Math.abs(sy - rawY);
        if (dy < bestDistY) {
          bestDistY = dy;
          bestPrice = r.nq_strike;
          bestY = sy;
          snapped = true;
        }
      }

      return { x: bestX, y: bestY, ts: bestTs, price: bestPrice, snapped };
    },
    [magnetEnabled, makeCoordHelpers, visibleWindow, sideProfiles.visibleGexRows],
  );

  const syncOverlayPropsRef = useRef({
    syncHoverTs,
    syncHoverPrice,
    highlightedDomPrice,
  });
  syncOverlayPropsRef.current = {
    syncHoverTs,
    syncHoverPrice,
    highlightedDomPrice,
  };

  useEffect(() => {
    paintCrosshairOverlayRef.current();
  }, [syncHoverTs, syncHoverPrice, highlightedDomPrice, chartTheme]);

  // High-DPI Trader Dale Crisp Matrix + Superchart Renderer (direct commit draw, zero double-rAF lag)
  useEffect(() => {
    const reactVisibleWindow = visibleWindow;
    const reactChartStats = chartStats;
    const reactPanBars = panBars;

    const drawMainFrame = () => {
      const canvas = canvasRef.current;
      const container = containerRef.current;
      if (!canvas || !container) return;

      const dragVp = liveDragViewportRef.current;
      const panBars = dragVp?.panBars !== undefined ? dragVp.panBars : reactPanBars;
      let visibleWindow = reactVisibleWindow;
      let chartStats = reactChartStats;

      if (dragVp) {
        const total = activeCandles.length;
        if (total > 0) {
          const slotsCount = Math.max(1, Math.min(total, candleLimit));
          const minPan = -Math.max(12, Math.round(slotsCount * 0.9));
          const maxPan = Math.max(0, total - slotsCount);
          const clampedPan = Math.min(Math.max(panBars, minPan), maxPan);
          const rightEdgeIndex = total - clampedPan;
          const leftEdgeIndex = rightEdgeIndex - slotsCount;
          const startIdx = Math.max(0, Math.floor(leftEdgeIndex));
          const endIdx = Math.min(total, Math.ceil(rightEdgeIndex));
          const firstBarSlot = startIdx - leftEdgeIndex;
          const slice = activeCandles.slice(startIdx, endIdx);
          visibleWindow = {
            slice,
            summarySlice: cumulativeSeries.slice(startIdx, endIdx),
            startIdx,
            endIdx,
            leftEdgeIndex,
            firstBarSlot,
            slotsCount,
            rsiSlice: fullIndicators.rsi.length
              ? slice.map((_, i) => fullIndicators.rsi[startIdx + i - fullIndicators.offset] ?? NaN)
              : [],
          };
          const effAutoFitY = dragVp.autoFitY !== undefined ? dragVp.autoFitY : autoFitY;
          const effYCenter = dragVp.yCenter !== undefined ? dragVp.yCenter : yCenterOverride;
          const effYSpan = dragVp.ySpan !== undefined ? dragVp.ySpan : ySpanOverride;
          if (!effAutoFitY && effYCenter !== null && effYSpan !== null && effYSpan > 0) {
            chartStats = {
              ...reactChartStats,
              minP: effYCenter - effYSpan * 0.5,
              maxP: effYCenter + effYSpan * 0.5,
            };
          } else {
            const visSlice = slice.length > 0 ? slice : activeCandles.slice(-Math.min(activeCandles.length, candleLimit));
            if (visSlice.length > 0) {
              let minP = Number.POSITIVE_INFINITY;
              let maxP = Number.NEGATIVE_INFINITY;
              let maxLvlTotal = 1e-6;
              let maxLvlSide = 1e-6;
              let maxCandleDelta = 1e-6;
              const dragApproxColW = Math.max(container.clientWidth - 160, 400) / Math.max(visSlice.length, 1);
              const dragNeedLevelScan = dragApproxColW >= 18;
              for (let i = 0; i < visSlice.length; i++) {
                const c = visSlice[i];
                if (c.l < minP) minP = c.l;
                if (c.h > maxP) maxP = c.h;
                const absD = Math.abs(c.delta);
                if (absD > maxCandleDelta) maxCandleDelta = absD;
                if (dragNeedLevelScan) {
                  const lvls = c.levels;
                  for (let j = 0; j < lvls.length; j++) {
                    const lv = lvls[j];
                    if (lv.price < minP) minP = lv.price;
                    if (lv.price > maxP) maxP = lv.price;
                    if (lv.totalVol > maxLvlTotal) maxLvlTotal = lv.totalVol;
                    if (lv.bidVol > maxLvlSide) maxLvlSide = lv.bidVol;
                    if (lv.askVol > maxLvlSide) maxLvlSide = lv.askVol;
                  }
                }
              }
              const spanRaw = Math.max(maxP - minP, 1e-6);
              const padTopP = Math.max(spanRaw * 0.085, reactChartStats.baseStep * 1.3, (visSlice[0]?.c || 100) * 0.00025);
              const padBotP = Math.max(spanRaw * 0.135, reactChartStats.baseStep * 1.9, (visSlice[0]?.c || 100) * 0.0004);
              chartStats = {
                ...reactChartStats,
                minP: minP - padBotP,
                maxP: maxP + padTopP,
                autoMinP: minP - padBotP,
                autoMaxP: maxP + padTopP,
                maxLvlTotal,
                maxLvlSide,
                maxCandleDelta,
              };
            }
          }
        }
      }

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const width = Math.max(container.clientWidth, 560);
      const height = canvasTotalH;

      if (canvas.width !== Math.floor(width * dpr) || canvas.height !== Math.floor(height * dpr)) {
        canvas.width = Math.floor(width * dpr);
        canvas.height = Math.floor(height * dpr);
        canvas.style.width = '100%';
        canvas.style.height = `${height}px`;
      }

      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const twCache = textWidthCacheRef.current;
      const measureCached = (font: string, text: string): number => {
        const key = `${font}|${text}`;
        const hit = twCache.get(key);
        if (hit !== undefined) return hit;
        ctx.font = font;
        const w = ctx.measureText(text).width;
        if (twCache.size > 2400) twCache.clear();
        twCache.set(key, w);
        return w;
      };

      const isLight = chartTheme === 'classic';
      const cw = getColorwaySpec(candleColorway);
      const layout = getLayout(width);
      const isWhiteGoldTheme = candleColorway === 'white_gold';
    // Color-code GEX/DEX strictly to match candle colorway:
    // Puts & +GEX = candle-UP color (green normally), Calls & -GEX = candle-DOWN color (red normally),
    // FLIP & NET = always golden unless on white_gold colorway, where they turn blue.
    const gexPutBarCol = cw.bullFill;
    const gexCallBarCol = cw.bearFill;
    const gexPutLineCol = isLight && cw.bullFill.toLowerCase() === '#f8fafc' ? cw.bullBorderLight : cw.bullFill;
    const gexCallLineCol =
      isLight && cw.bearFill.toLowerCase() === '#0f172a'
        ? cw.bearBorderLight
        : candleColorway === 'white_black' && !isLight
          ? '#94a3b8'
          : cw.bearFill;
    const gexPutTextCol = isLight ? cw.bullBorderLight : cw.bullFill;
    const gexCallTextCol = isLight
      ? cw.bearBorderLight
      : candleColorway === 'white_black'
        ? '#e2e8f0'
        : cw.bearFill;
    const gexNetFlipBarCol = isWhiteGoldTheme ? '#38bdf8' : '#fbbf24';
    const gexNetFlipLineCol = isWhiteGoldTheme ? '#0ea5e9' : '#f59e0b';
    const gexNetFlipTextCol = isWhiteGoldTheme
      ? isLight
        ? '#0369a1'
        : '#7dd3fc'
      : isLight
        ? '#b45309'
        : '#fcd34d';
    const gexPutBg = isLight
      ? cw.bullHeatLight[0]
      : cw.bullHeatDark[1];
    const gexCallBg = isLight
      ? cw.bearHeatLight[0]
      : cw.bearHeatDark[1];
    const gexFlipBg = isWhiteGoldTheme
      ? isLight
        ? '#e0f2fe'
        : '#082f49'
      : isLight
        ? '#fef3c7'
        : '#451a03';

    const {
      padLeft,
      padTop,
      summaryRowsCount,
      summaryRowH,
      cvdPaneH,
      rsiPaneH,
      overlaySubPaneH,
      footerH,
      plotW,
      priceAxisX,
      priceAxisW,
      vpWingW,
      ofWingW,
      vpOfZeroX,
      tpoInnerMaxW,
      domEdgeW,
      domLeft,
      domRight,
      gexWingW,
      dexWingW,
      gexDexZeroX,
      candleLeft,
      candleRight,
      candleW,
    } = layout;
    const plotH = Math.max(180, height - padTop - footerH - cvdPaneH - rsiPaneH - overlaySubPaneH);
    const rayRightX = effectiveDomActive && domEdgeW > 0 ? Math.max(candleLeft + 40, domLeft - 3) : priceAxisX;
    const hvnRightCap = effectiveDomActive && domEdgeW > 0 ? Math.max(candleLeft + 40, domLeft - 6) : candleRight - 4;

    // Theme Palette Tokens
    const bgMain = isLight ? '#ffffff' : '#0a0d14';
    const panelBg = isLight ? '#f8fafc' : '#0d121b';
    const headerBg = isLight ? '#f1f5f9' : '#111622';
    const gridRowCol = isLight ? '#e2e8f0' : 'rgba(30, 41, 59, 0.55)';
    const gridColLine = isLight ? '#edf2f7' : 'rgba(30, 41, 59, 0.42)';
    const borderCol = isLight ? '#cbd5e1' : '#1e293b';
    const textPrimary = isLight ? '#0f172a' : '#e2e8f0';
    const textMuted = isLight ? '#475569' : '#7c8ba3';
    const imbBlue = isLight ? '#1d4ed8' : '#60a5fa';
    const pocBorderCol = isLight ? '#0f172a' : '#f59e0b';

    ctx.fillStyle = bgMain;
    ctx.fillRect(0, 0, width, height);

    // Header & Crisp Left/Right Price Axis Backings
    ctx.fillStyle = headerBg;
    ctx.fillRect(0, 0, width, padTop);
    ctx.fillStyle = panelBg;
    ctx.fillRect(0, padTop, padLeft, plotH);
    ctx.fillRect(priceAxisX, padTop, priceAxisW, plotH);

    // Header Titles cleanly aligned
    ctx.font = 'bold 10px ui-monospace, SFMono-Regular, monospace';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = textMuted;
    ctx.textAlign = 'center';
    ctx.fillText('PRICE', LEFT_PRICE_W * 0.5, padTop * 0.5);

    ctx.fillStyle = textPrimary;
    ctx.font = 'bold 10px ui-monospace, SFMono-Regular, monospace';
    ctx.textAlign = 'left';
    ctx.fillText(`${symbol} · ${timeframe} Volume Flow`, candleLeft + 8, padTop * 0.5);

    if (showTpoCol && tpoInnerMaxW > 0) {
      ctx.font = 'bold 9.5px ui-monospace, SFMono-Regular, monospace';
      ctx.textAlign = 'right';
      ctx.fillStyle = '#f59e0b';
      ctx.fillText('TPO', priceAxisX - 8, padTop * 0.5);
    }

    ctx.textAlign = 'center';
    ctx.font = 'bold 10px ui-monospace, SFMono-Regular, monospace';
    ctx.fillStyle = textMuted;
    ctx.fillText('LAST', priceAxisX + priceAxisW * 0.5, padTop * 0.5);

    const vis = visibleWindow.slice;
    const sumSlice = visibleWindow.summarySlice;
    if (!candles.length || chartStats.maxP <= chartStats.minP) {
      ctx.fillStyle = unavailableReason ? '#d97706' : textMuted;
      ctx.font = '12px ui-monospace, SFMono-Regular, monospace';
      ctx.textAlign = 'left';
      ctx.fillText(
        unavailableReason || 'Streaming verified exchange orderflow & tick history...',
        padLeft + 18,
        padTop + 36,
      );
      const chCanvas = crosshairCanvasRef.current;
      if (chCanvas) {
        const chCtx = chCanvas.getContext('2d');
        chCtx?.clearRect(0, 0, chCanvas.width, chCanvas.height);
      }
      return;
    }

    const coordHelpers = (() => {
      if (!dragVp) return makeCoordHelpers(layout, plotH);
      const slotsCount = visibleWindow.slotsCount;
      const localColW = layout.candleW / Math.max(slotsCount, 1);
      const minP = chartStats.minP;
      const maxP = chartStats.maxP;
      const spanP = Math.max(maxP - minP, 1e-6);
      const fShift = visibleWindow.firstBarSlot + 0.5;
      const localPriceToY = (p: number) => layout.padTop + ((maxP - p) / spanP) * plotH;
      const localYToPrice = (y: number) => maxP - ((y - layout.padTop) / plotH) * spanP;
      const localTsToX = (ts: number): number => {
        if (!vis.length) {
          const fallbackLast = activeCandles[activeCandles.length - 1];
          if (!fallbackLast) return layout.candleLeft;
          const offsetBars = (ts - fallbackLast.t) / Math.max(barStepMs, 1);
          return layout.candleLeft + (activeCandles.length - 1 - visibleWindow.leftEdgeIndex + offsetBars + 0.5) * localColW;
        }
        if (ts <= vis[0].t) {
          const offsetBars = (ts - vis[0].t) / Math.max(barStepMs, 1);
          return layout.candleLeft + (offsetBars + fShift) * localColW;
        }
        const lastIdx = vis.length - 1;
        if (ts >= vis[lastIdx].t) {
          const offsetBars = (ts - vis[lastIdx].t) / Math.max(barStepMs, 1);
          return layout.candleLeft + (lastIdx + offsetBars + fShift) * localColW;
        }
        let lo = 0;
        let hi = lastIdx;
        while (lo + 1 < hi) {
          const mid = (lo + hi) >> 1;
          if (vis[mid].t <= ts) lo = mid;
          else hi = mid;
        }
        const dt = Math.max(vis[hi].t - vis[lo].t, 1);
        const frac = (ts - vis[lo].t) / dt;
        return layout.candleLeft + (lo + frac + fShift) * localColW;
      };
      return { colW: localColW, priceToY: localPriceToY, yToPrice: localYToPrice, tsToX: localTsToX };
    })();
    const { colW, priceToY, yToPrice, tsToX } = coordHelpers;

    // 1. Clean Major Price Horizontal Gridlines (batched into a single stroke)
    const rowBins = sideProfiles.binCount;
    const tickLabelsCount = 12;
    const labelStep = Math.max(1, Math.floor(rowBins / tickLabelsCount));
    ctx.save();
    ctx.strokeStyle = gridRowCol;
    ctx.lineWidth = 1;
    ctx.globalAlpha = isLight ? 0.55 : 0.42;
    ctx.beginPath();
    for (let i = 1; i < rowBins; i += labelStep) {
      const p = chartStats.minP + ((i + 0.5) / rowBins) * (chartStats.maxP - chartStats.minP);
      const y = Math.round(priceToY(p)) + 0.5;
      ctx.moveTo(0, y);
      ctx.lineTo(priceAxisX, y);
    }
    ctx.stroke();
    ctx.restore();

    // Crisp Left Price Ladder Labels
    ctx.font = '10.5px ui-monospace, SFMono-Regular, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = textPrimary;
    for (let i = 1; i < rowBins; i += labelStep) {
      const p = chartStats.minP + ((i + 0.5) / rowBins) * (chartStats.maxP - chartStats.minP);
      const y = priceToY(p);
      ctx.fillText(fmtAxisPrice(p), LEFT_PRICE_W - 6, y);
    }

    // Clip Main Plot Area
    ctx.save();
    ctx.beginPath();
    ctx.rect(padLeft, padTop, plotW, plotH);
    ctx.clip();

    // 1.5 #10 Multi-Session Background Shading (Asia / London / RTH Open / NY Lunch / Power Hour ET)
    if (vis.length > 0 && styleCfg.sessionShading) {
      const getSessKind = (etMin: number): 'asia' | 'london' | 'rth_open' | 'lunch' | 'power' | 'eth' => {
        if (etMin >= 9 * 60 + 30 && etMin < 11 * 60 + 30) return 'rth_open';
        if (etMin >= 11 * 60 + 30 && etMin < 14 * 60) return 'lunch';
        if (etMin >= 14 * 60 && etMin < 16 * 60) return 'power';
        if (etMin >= 3 * 60 && etMin < 8 * 60 + 30) return 'london';
        if (etMin >= 18 * 60 || etMin < 3 * 60) return 'asia';
        return 'eth';
      };
      const sessColors: Record<ReturnType<typeof getSessKind>, string> = isLight
        ? {
            asia: 'rgba(139, 92, 246, 0.032)',
            london: 'rgba(245, 158, 11, 0.035)',
            rth_open: 'rgba(14, 165, 233, 0.055)',
            lunch: 'rgba(100, 116, 139, 0.025)',
            power: 'rgba(16, 185, 129, 0.048)',
            eth: 'rgba(14, 165, 233, 0.015)',
          }
        : {
            asia: 'rgba(139, 92, 246, 0.032)',
            london: 'rgba(245, 158, 11, 0.028)',
            rth_open: 'rgba(56, 189, 248, 0.045)',
            lunch: 'rgba(100, 116, 139, 0.018)',
            power: 'rgba(16, 185, 129, 0.038)',
            eth: 'rgba(56, 189, 248, 0.012)',
          };
      let runStart = 0;
      let prevKind = getSessKind(getEtParts(vis[0].t).minutesFromMidnight);
      for (let i = 1; i <= vis.length; i++) {
        const curKind = i < vis.length ? getSessKind(getEtParts(vis[i].t).minutesFromMidnight) : null;
        if (curKind !== prevKind) {
          const sx = candleLeft + (runStart + visibleWindow.firstBarSlot) * colW;
          const sw = (i - runStart) * colW;
          ctx.fillStyle = sessColors[prevKind];
          ctx.fillRect(sx, padTop, Math.max(sw, 1), plotH);
          if (curKind !== null) {
            runStart = i;
            prevKind = curKind;
          }
        }
      }
    }

    // 2. Subtle Fixed Range Value-Area Band (drawn strictly inside user-placed Fixed Range VP)
    // Fixed Range VP bounding box & butterfly cloud are rendered together in section 6 below so the area stays a clean, super see-through light white box.

    // 2c. EMBEDDED OPPOSITE RIGHT INSIDE-PLOT TPO PROFILE (flush against priceAxisX, expanding left!)
    if (showTpoCol && tpoInnerMaxW > 0) {
      const tpoRowH = Math.max(plotH / sideProfiles.binCount - 1, 2.5);
      const cellMaxW = Math.min(Math.max((tpoInnerMaxW - 6) / Math.max(sideProfiles.tpoMaxCount, 1), 3), 9.5);
      for (let i = 0; i < sideProfiles.binCount; i++) {
        const pMid = sideProfiles.baseMinP + (i + 0.5) * sideProfiles.binStep;
        const ry = priceToY(pMid);
        const letters = sideProfiles.tpoBins[i];
        if (letters.length > 0) {
          const isTpoPoc = i === sideProfiles.tpoPocIdx;
          const inTpoVa = i >= sideProfiles.tpoVaLo && i <= sideProfiles.tpoVaHi;
          for (let li = 0; li < letters.length; li++) {
            const lx = priceAxisX - 3 - (li + 1) * cellMaxW;
            if (lx < priceAxisX - tpoInnerMaxW) break;
            ctx.fillStyle = isTpoPoc
              ? 'rgba(245, 158, 11, 0.58)'
              : inTpoVa
                ? isLight
                  ? 'rgba(139, 92, 246, 0.36)'
                  : 'rgba(139, 92, 246, 0.40)'
                : isLight
                  ? 'rgba(167, 139, 250, 0.22)'
                  : 'rgba(99, 102, 241, 0.22)';
            ctx.fillRect(lx, ry - tpoRowH * 0.48, Math.max(cellMaxW - 1, 2), tpoRowH * 0.96);
            if (cellMaxW >= 7.5 && tpoRowH >= 9) {
              ctx.fillStyle = isLight ? 'rgba(30, 27, 75, 0.78)' : 'rgba(248, 250, 252, 0.78)';
              ctx.font = `bold ${Math.min(Math.floor(tpoRowH - 1.5), 8.5)}px ui-monospace, SFMono-Regular, monospace`;
              ctx.textAlign = 'center';
              ctx.textBaseline = 'middle';
              ctx.fillText(letters[li], lx + cellMaxW * 0.5 - 0.5, ry + 0.5);
            }
          }
        }
      }
    }

    // 2d & 2d2. Session Anchored VP and Composite Multi-Day VP moved into the 3rd Butterfly Cloud slot.

    // 2d3. #49 Simple Market Profile (TPO Indicator — clean blocks & letters per session)
    if (simpleTpoCfg.enabled && simpleTpoCfg.visible && computedSimpleTpo.length > 0) {
      ctx.save();
      for (const sess of computedSimpleTpo) {
        const sx0 = tsToX(sess.startTs) - colW * 0.45;
        const sx1 = tsToX(sess.endTs) + colW * 0.45;
        if (sx1 < candleLeft || sx0 > candleRight) continue;
        const xBase = Math.max(candleLeft + 2, sx0);
        const blockW = Math.max(4, Math.min(8, ((sx1 - sx0) * 0.45) / Math.max(sess.maxCount, 1)));
        for (let ri = 0; ri < sess.rows; ri++) {
          const letters = sess.bins[ri];
          if (!letters.length) continue;
          const pTop = sess.minP + (ri + 1) * sess.binStep;
          const pBot = sess.minP + ri * sess.binStep;
          const ryTop = priceToY(pTop);
          const ryBot = priceToY(pBot);
          if (ryBot < padTop || ryTop > padTop + plotH) continue;
          const rh = Math.max(2, ryBot - ryTop - 0.8);
          const isPoc = ri === sess.pocIdx;
          const inVa = ri >= sess.vaLo && ri <= sess.vaHi;
          for (let li = 0; li < letters.length; li++) {
            const bx = xBase + li * (blockW + 1);
            if (bx > rayRightX - 8) break;
            ctx.fillStyle = hexToRgba(
              isPoc && simpleTpoCfg.showPoc ? simpleTpoCfg.pocColor : simpleTpoCfg.color,
              isPoc ? Math.min(0.95, simpleTpoCfg.opacity + 0.15) : inVa ? simpleTpoCfg.opacity * 0.72 : simpleTpoCfg.opacity * 0.34,
            );
            ctx.fillRect(bx, ryTop, blockW, rh);
            if (blockW >= 6 && rh >= 8) {
              ctx.fillStyle = isLight ? '#0f172a' : '#f8fafc';
              ctx.font = 'bold 7.5px ui-monospace, SFMono-Regular, monospace';
              ctx.textAlign = 'center';
              ctx.textBaseline = 'middle';
              ctx.fillText(letters[li], bx + blockW * 0.5, ryTop + rh * 0.5);
            }
          }
        }
        if (simpleTpoCfg.showPoc) {
          const py = Math.round(priceToY(sess.pocPrice)) + 0.5;
          if (py >= padTop && py <= padTop + plotH) {
            ctx.strokeStyle = hexToRgba(simpleTpoCfg.pocColor, 0.8);
            ctx.lineWidth = 1.2;
            ctx.beginPath();
            ctx.moveTo(xBase, py);
            ctx.lineTo(Math.min(rayRightX, sx1), py);
            ctx.stroke();
          }
        }
        if (simpleTpoCfg.showVa) {
          ctx.strokeStyle = hexToRgba(simpleTpoCfg.color, 0.5);
          ctx.setLineDash([3, 3]);
          ctx.lineWidth = 1;
          for (const p of [sess.vahPrice, sess.valPrice]) {
            const vy = Math.round(priceToY(p)) + 0.5;
            if (vy >= padTop && vy <= padTop + plotH) {
              ctx.beginPath();
              ctx.moveTo(xBase, vy);
              ctx.lineTo(Math.min(rayRightX, sx1), vy);
              ctx.stroke();
            }
          }
          ctx.setLineDash([]);
        }
      }
      ctx.restore();
    }

    // 2d4. #51 Opening Range Breakout (ORB) Boxes
    if (orbCfg.enabled && orbCfg.visible && computedOrbBoxes.length > 0) {
      ctx.save();
      for (const box of computedOrbBoxes) {
        const bx0 = Math.max(candleLeft, tsToX(box.startTs) - colW * 0.4);
        const bx1 = Math.min(rayRightX, tsToX(box.orbEndTs) + colW * 0.4);
        const sessEnd = Math.min(rayRightX, tsToX(box.sessionEndTs) + colW * 0.4);
        if (sessEnd < candleLeft || bx0 > rayRightX) continue;
        const yHi = priceToY(box.high);
        const yLo = priceToY(box.low);
        const yMid = priceToY(box.mid);
        if (yLo < padTop || yHi > padTop + plotH) continue;

        ctx.fillStyle = hexToRgba(orbCfg.boxColor, 0.11);
        ctx.fillRect(bx0, yHi, Math.max(bx1 - bx0, 6), Math.max(yLo - yHi, 2));
        ctx.strokeStyle = hexToRgba(orbCfg.boxColor, 0.72);
        ctx.lineWidth = 1.1;
        ctx.strokeRect(bx0 + 0.5, yHi + 0.5, Math.max(bx1 - bx0 - 1, 5), Math.max(yLo - yHi - 1, 2));

        // Extend High/Low across session
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(bx0, Math.round(yHi) + 0.5);
        ctx.lineTo(sessEnd, Math.round(yHi) + 0.5);
        ctx.moveTo(bx0, Math.round(yLo) + 0.5);
        ctx.lineTo(sessEnd, Math.round(yLo) + 0.5);
        ctx.stroke();

        if (orbCfg.showMid) {
          ctx.strokeStyle = hexToRgba(orbCfg.boxColor, 0.45);
          ctx.beginPath();
          ctx.moveTo(bx0, Math.round(yMid) + 0.5);
          ctx.lineTo(sessEnd, Math.round(yMid) + 0.5);
          ctx.stroke();
        }
        if (orbCfg.showTargets && box.range > 0) {
          ctx.strokeStyle = hexToRgba(orbCfg.boxColor, 0.35);
          for (const tgt of [box.high + box.range * 0.5, box.high + box.range, box.low - box.range * 0.5, box.low - box.range]) {
            const yt = Math.round(priceToY(tgt)) + 0.5;
            if (yt >= padTop + 4 && yt <= padTop + plotH - 4) {
              ctx.beginPath();
              ctx.moveTo(bx1, yt);
              ctx.lineTo(sessEnd, yt);
              ctx.stroke();
            }
          }
        }
        ctx.setLineDash([]);
        ctx.font = 'bold 8.5px ui-monospace, SFMono-Regular, monospace';
        ctx.fillStyle = orbCfg.boxColor;
        ctx.textAlign = 'left';
        ctx.fillText(`ORB ${orbCfg.durationMins}m`, bx0 + 4, Math.max(padTop + 10, yHi - 4));
      }
      ctx.restore();
    }

    // 2d5. #48 Poor High / Poor Low Zones
    if (poorHlCfg.enabled && poorHlCfg.visible && computedPoorHl.length > 0) {
      ctx.save();
      for (const pz of computedPoorHl) {
        const py = Math.round(priceToY(pz.price)) + 0.5;
        if (py < padTop + 4 || py > padTop + plotH - 4) continue;
        const px0 = Math.max(candleLeft, tsToX(pz.startTs) - colW * 0.4);
        const px1 = pz.endTs !== null ? Math.min(rayRightX, tsToX(pz.endTs)) : rayRightX;
        if (px1 <= px0 + 4) continue;
        const col = pz.kind === 'POOR_HIGH' ? poorHlCfg.highColor : poorHlCfg.lowColor;
        ctx.strokeStyle = col;
        ctx.globalAlpha = pz.mitigated ? 0.38 : 0.85;
        ctx.setLineDash([2, 3]);
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        ctx.moveTo(px0, py);
        ctx.lineTo(px1, py);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.font = 'bold 8px ui-monospace, SFMono-Regular, monospace';
        ctx.fillStyle = col;
        ctx.textAlign = 'left';
        ctx.fillText(pz.kind === 'POOR_HIGH' ? 'POOR HI' : 'POOR LO', px0 + 4, pz.kind === 'POOR_HIGH' ? py - 5 : py + 9);
      }
      ctx.restore();
    }

    // 2d6. #58 Named Saved Fixed Range VP Snapshots (Butterfly Cloud: Delta ← | → Volume Gold)
    if (vpSnapshots.length > 0) {
      for (const snap of vpSnapshots) {
        if (!snap.visible) continue;
        const loT = Math.min(snap.t1, snap.t2);
        const hiT = Math.max(snap.t1, snap.t2);
        const sx0 = Math.max(candleLeft, tsToX(loT) - colW * 0.45);
        const sx1 = Math.min(candleRight, tsToX(hiT) + colW * 0.45);
        if (sx1 <= candleLeft || sx0 >= candleRight || sx1 <= sx0 + 10) continue;
        const sub = sliceCandlesByTime(activeCandles, loT, hiT);
        if (sub.length < 1) continue;
        let minS = Infinity;
        let maxS = -Infinity;
        for (const c of sub) { if (c.l < minS) minS = c.l; if (c.h > maxS) maxS = c.h; }
        if (!Number.isFinite(minS) || maxS <= minS) continue;
        const sRows = 32;
        const sStep = Math.max((maxS - minS) / sRows, 1e-6);
        const sBins = new Float64Array(sRows);
        const sDelta = new Float64Array(sRows);
        let sMax = 1e-6;
        let sMaxAbsD = 1e-6;
        let sPoc = 0;
        for (const c of sub) {
          const divS = getUnitDivisor(c);
          if (c.levels.length > 0 && (c.isExactFootprint || c.hasSubBarProfile)) {
            for (const lv of c.levels) {
              const bi = Math.max(0, Math.min(sRows - 1, Math.floor((lv.price - minS) / sStep)));
              const v = (lv.totalVol || lv.askVol + lv.bidVol) / divS;
              const d = (lv.askVol - lv.bidVol) / divS;
              sBins[bi] += v;
              sDelta[bi] += d;
              if (sBins[bi] > sMax) { sMax = sBins[bi]; sPoc = bi; }
            }
          } else {
            const lIdx = Math.max(0, Math.floor((c.l - minS) / sStep));
            const hIdx = Math.min(sRows - 1, Math.floor((c.h - minS) / sStep));
            const touched = Math.max(1, hIdx - lIdx + 1);
            const perR = (c.v / divS) / touched;
            const signD = c.c >= c.o ? 1 : -1;
            for (let bi = lIdx; bi <= hIdx; bi++) {
              sBins[bi] += perR;
              sDelta[bi] += perR * signD;
              if (sBins[bi] > sMax) { sMax = sBins[bi]; sPoc = bi; }
            }
          }
        }
        for (let bi = 0; bi < sRows; bi++) {
          const ad = Math.abs(sDelta[bi]);
          if (ad > sMaxAbsD) sMaxAbsD = ad;
        }
        const spanW = sx1 - sx0;
        const halfW = Math.max(12, Math.min(spanW * 0.44, 130));
        const zeroX = sx0 + spanW * 0.5;
        const boxTop = Math.max(padTop, Math.min(priceToY(maxS), priceToY(minS)));
        const boxBot = Math.min(padTop + plotH, Math.max(priceToY(maxS), priceToY(minS)));
        if (boxBot <= boxTop + 2) continue;

        ctx.save();
        ctx.fillStyle = isLight ? 'rgba(15, 23, 42, 0.028)' : 'rgba(255, 255, 255, 0.045)';
        ctx.fillRect(sx0, boxTop, spanW, boxBot - boxTop);
        ctx.strokeStyle = isLight ? 'rgba(15, 23, 42, 0.14)' : 'rgba(255, 255, 255, 0.16)';
        ctx.lineWidth = 1;
        ctx.strokeRect(sx0 + 0.5, boxTop + 0.5, spanW - 1, boxBot - boxTop - 1);

        ctx.strokeStyle = isLight ? 'rgba(71, 85, 105, 0.30)' : 'rgba(255, 255, 255, 0.28)';
        ctx.beginPath();
        ctx.moveTo(Math.round(zeroX) + 0.5, boxTop);
        ctx.lineTo(Math.round(zeroX) + 0.5, boxBot);
        ctx.stroke();

        for (let bi = 0; bi < sRows; bi++) {
          if (sBins[bi] <= 0) continue;
          const ryT = priceToY(minS + (bi + 1) * sStep);
          const ryB = priceToY(minS + bi * sStep);
          const midY = (ryT + ryB) * 0.5;
          const bh = Math.max(1.5, Math.min(ryB - ryT - 0.6, 5.2));
          const isPoc = bi === sPoc;

          const dv = sDelta[bi];
          if (Math.abs(dv) > sMaxAbsD * 0.002) {
            const dw = Math.max(1.5, Math.min(halfW, (Math.abs(dv) / sMaxAbsD) * halfW));
            ctx.globalAlpha = isPoc ? 1 : 0.78;
            ctx.fillStyle = dv >= 0 ? gexPutBarCol : gexCallBarCol;
            ctx.fillRect(zeroX - dw, midY - bh * 0.5, dw, bh);
          }
          const vw = Math.max(1.5, Math.min(halfW, (sBins[bi] / sMax) * halfW));
          ctx.globalAlpha = isPoc ? 1 : 0.62;
          ctx.fillStyle = gexNetFlipBarCol;
          ctx.fillRect(zeroX, midY - bh * 0.5, vw, bh);
        }
        ctx.globalAlpha = 1;
        ctx.font = 'bold 8px ui-monospace, SFMono-Regular, monospace';
        ctx.fillStyle = gexNetFlipTextCol;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.fillText(`VP: ${snap.name}`, sx0 + 4, boxTop + 4);
        ctx.restore();
      }
    }

    // 2e. HVN Levels (clean clustered imbalanced volume zones without overlapping or colliding with DOM)
    if (hvnCfg.enabled && hvnCfg.visible && computedHvnZones.length > 0) {
      ctx.save();
      const placedHvnLabelYs: number[] = [];
      for (const z of computedHvnZones) {
        const zx0 = Math.max(candleLeft, tsToX(z.originTs) - colW * 0.45);
        const rawZx1 = z.mitigatedTs !== null ? tsToX(z.mitigatedTs) + colW * 0.45 : hvnRightCap;
        const zx1 = Math.min(hvnRightCap, rawZx1);
        if (zx1 <= candleLeft || zx0 >= hvnRightCap || zx1 <= zx0 + 4) continue;

        const zyTop = priceToY(z.highP);
        const zyBot = priceToY(z.lowP);
        if (zyBot < padTop || zyTop > padTop + plotH) continue;
        const rawH = Math.max(2, zyBot - zyTop);
        const boxH = Math.min(13, Math.max(rawH, 6));
        const boxY = zyTop - (boxH - rawH) * 0.5;
        const midY = boxY + boxH * 0.5;

        const isBull = z.side === 'BULL';
        const isMit = z.mitigatedTs !== null;
        const strength = Math.min(1, Math.max(0.35, (z.imbPct - 50) / 40));

        ctx.fillStyle = isBull
          ? `rgba(16, 185, 129, ${isMit ? 0.05 : 0.08 + strength * 0.08})`
          : `rgba(244, 63, 94, ${isMit ? 0.05 : 0.08 + strength * 0.08})`;
        ctx.fillRect(zx0, boxY, zx1 - zx0, boxH);

        ctx.strokeStyle = isBull
          ? `rgba(16, 185, 129, ${isMit ? 0.2 : 0.35 + strength * 0.25})`
          : `rgba(244, 63, 94, ${isMit ? 0.2 : 0.35 + strength * 0.25})`;
        ctx.lineWidth = 1;
        ctx.strokeRect(zx0 + 0.5, boxY + 0.5, Math.max(zx1 - zx0 - 1, 1), Math.max(boxH - 1, 1));

        // Crisp inner POC midline
        const pocY = Math.round(priceToY(z.price)) + 0.5;
        ctx.save();
        ctx.strokeStyle = isBull
          ? `rgba(52, 211, 153, ${isMit ? 0.28 : 0.65})`
          : `rgba(251, 113, 133, ${isMit ? 0.28 : 0.65})`;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(zx0, pocY);
        ctx.lineTo(zx1, pocY);
        ctx.stroke();
        ctx.restore();

        if (hvnCfg.showBadges && zx1 - zx0 >= 56 && !placedHvnLabelYs.some((py) => Math.abs(py - midY) < 16)) {
          placedHvnLabelYs.push(midY);
          const volTxt = fmtCellQty(Math.round(z.vol));
          const txt = `HVN ${volTxt} · ${z.imbPct}%`;
          ctx.font = 'bold 8.5px ui-monospace, SFMono-Regular, monospace';
          const tw = ctx.measureText(txt).width;
          const pillW = tw + 10;
          const pillX = Math.max(zx0 + 3, zx1 - pillW - 4);
          const pillY = midY - 6.5;
          ctx.fillStyle = isLight ? 'rgba(255,255,255,0.9)' : 'rgba(10,14,22,0.88)';
          ctx.beginPath();
          ctx.roundRect(pillX, pillY, pillW, 13, 2.5);
          ctx.fill();
          ctx.strokeStyle = isBull ? 'rgba(16,185,129,0.5)' : 'rgba(244,63,94,0.5)';
          ctx.lineWidth = 0.8;
          ctx.stroke();
          ctx.fillStyle = isBull ? (isLight ? '#047857' : '#6ee7b7') : isLight ? '#be123c' : '#fda4af';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(txt, pillX + 5, midY + 0.5);
        }
      }
      ctx.restore();
    }

    // 2f. #4 Key Futures Session Levels (PDH/PDL/PDC, ONH/ONL, IBH/IBL, dPOC/dVAH/dVAL, nPOC)
    if (sessionLevelsCfg.enabled && sessionLevelsCfg.visible && computedSessionLevels.items.length > 0) {
      ctx.save();
      const placedLvlYs: number[] = [];
      for (const lvl of computedSessionLevels.items) {
        if (!Number.isFinite(lvl.price) || lvl.price < chartStats.minP || lvl.price > chartStats.maxP) continue;
        const ly = Math.round(priceToY(lvl.price)) + 0.5;
        if (ly < padTop + 6 || ly > padTop + plotH - 6) continue;
        const xStart = Math.max(candleLeft, Math.min(rayRightX - 36, tsToX(lvl.startTs)));
        const xEnd = lvl.endTs !== null ? Math.min(rayRightX, tsToX(lvl.endTs)) : rayRightX;
        if (xEnd <= xStart + 6) continue;

        ctx.save();
        if (lvl.dashed) ctx.setLineDash([4, 3]);
        ctx.strokeStyle = lvl.color;
        ctx.lineWidth = lvl.kind === 'DPOC' || lvl.kind === 'NPOC' ? 1.5 : 1.15;
        ctx.globalAlpha = lvl.mitigated ? 0.45 : 0.85;
        ctx.beginPath();
        ctx.moveTo(xStart, ly);
        ctx.lineTo(xEnd, ly);
        ctx.stroke();

        if (!placedLvlYs.some((py) => Math.abs(py - ly) < 13)) {
          placedLvlYs.push(ly);
          const tag = `${lvl.tag} ${fmtAxisPrice(lvl.price)}`;
          ctx.setLineDash([]);
          ctx.font = 'bold 8.5px ui-monospace, SFMono-Regular, monospace';
          const tw = ctx.measureText(tag).width + 8;
          const bx = Math.max(candleLeft + 4, Math.min(hvnRightCap - tw - 4, xStart + 4));
          ctx.globalAlpha = 0.92;
          ctx.fillStyle = isLight ? 'rgba(255,255,255,0.92)' : 'rgba(9,13,21,0.9)';
          ctx.fillRect(bx, ly - 12, tw, 11);
          ctx.fillStyle = lvl.color;
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(tag, bx + 4, ly - 6.5);
        }
        ctx.restore();
      }
      ctx.restore();
    }

    // Guide lines strictly reserved for GEX, DEX, DOM, and active Trade Order/Position lines
    const usedGuideYs: number[] = [];
    const drawGuideLine = (
      price: number,
      label: string,
      color: string,
      dash: number[],
      lw = 1.2,
      alphaOverride?: number,
      explicitTag?: string,
    ) => {
      if (!Number.isFinite(price) || price < chartStats.minP || price > chartStats.maxP) return;
      const ly = Math.round(priceToY(price)) + 0.5;
      ctx.save();
      if (dash.length) ctx.setLineDash(dash);
      ctx.strokeStyle = color;
      ctx.lineWidth = lw;
      ctx.globalAlpha = alphaOverride ?? (isLight ? 0.85 : 0.78);
      ctx.beginPath();
      ctx.moveTo(padLeft, ly);
      ctx.lineTo(rayRightX, ly);
      ctx.stroke();

      if (!usedGuideYs.some((uy) => Math.abs(uy - ly) < 15)) {
        usedGuideYs.push(ly);
        const tag = explicitTag || `${label} ${fmtAxisPrice(price)}`;
        const tagW = tag.length * 6 + 12;
        const tagAnchorX = Math.min(candleRight - 4, rayRightX - 4);
        ctx.globalAlpha = 0.94;
        ctx.fillStyle = isLight ? 'rgba(255,255,255,0.92)' : 'rgba(10,13,20,0.90)';
        ctx.fillRect(tagAnchorX - tagW, ly - 13, tagW, 12);
        ctx.fillStyle = color;
        ctx.font = 'bold 9.5px ui-monospace, SFMono-Regular, monospace';
        ctx.textAlign = 'right';
        ctx.fillText(tag, tagAnchorX - 4, ly - 4);
      }
      ctx.restore();
    };

    // TradingView Holographic Position Boxes (Profit Green / Risk Red) with live drag sync
    if (effectivePositionZones.length > 0 && vis.length > 0) {
      const draggedTp = draggingLineOverride?.id?.includes('tp') ? draggingLineOverride.price : null;
      const draggedSl = draggingLineOverride?.id?.includes('sl') ? draggingLineOverride.price : null;
      for (const pz of effectivePositionZones) {
        const effTp = draggedTp !== null ? draggedTp : pz.tpPrice ?? null;
        const effSl = draggedSl !== null ? draggedSl : pz.slPrice ?? null;
        const xStart = Math.max(candleLeft, Math.min(candleRight - 140, tsToX(pz.entryTime)));
        const xEnd = candleRight - 4;
        const boxW = Math.max(xEnd - xStart, 40);
        const yEntry = priceToY(pz.entryPrice);

        ctx.save();
        if (effTp !== null && Number.isFinite(effTp)) {
          const yTp = priceToY(effTp);
          const rTop = Math.min(yEntry, yTp);
          const rH = Math.max(Math.abs(yTp - yEntry), 2);
          ctx.fillStyle = isLight ? 'rgba(16, 185, 129, 0.17)' : 'rgba(16, 185, 129, 0.16)';
          ctx.fillRect(xStart, rTop, boxW, rH);
          ctx.strokeStyle = 'rgba(16, 185, 129, 0.55)';
          ctx.lineWidth = 1;
          ctx.strokeRect(xStart + 0.5, rTop + 0.5, Math.max(boxW - 1, 1), Math.max(rH - 1, 1));

          const tpPts = Math.abs(effTp - pz.entryPrice);
          const tpDollars = tpPts * pz.qty * (pz.pointMultiplier || 1);
          const slPts = effSl !== null && Number.isFinite(effSl) ? Math.abs(pz.entryPrice - effSl) : 0;
          const rrTxt = slPts > 1e-6 ? ` · R:R ${(tpPts / slPts).toFixed(2)}` : '';
          if (rH >= 14 && boxW >= 95) {
            ctx.fillStyle = isLight ? '#047857' : '#6ee7b7';
            ctx.font = 'bold 9.5px ui-monospace, SFMono-Regular, monospace';
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            ctx.fillText(
              `TP +${tpPts.toFixed(2)} pts · +$${Math.round(tpDollars).toLocaleString()}${rrTxt}`,
              xStart + 8,
              rTop + Math.min(rH * 0.5, 11),
            );
          }
          if (pz.tp1Price !== null && pz.tp1Price !== undefined && Number.isFinite(pz.tp1Price)) {
            const yTp1 = Math.round(priceToY(pz.tp1Price)) + 0.5;
            if (yTp1 >= padTop && yTp1 <= padTop + plotH) {
              ctx.save();
              ctx.setLineDash([4, 3]);
              ctx.strokeStyle = '#34d399';
              ctx.lineWidth = 1.25;
              ctx.beginPath();
              ctx.moveTo(xStart, yTp1);
              ctx.lineTo(xEnd, yTp1);
              ctx.stroke();
              ctx.setLineDash([]);
              ctx.fillStyle = isLight ? '#065f46' : '#a7f3d0';
              ctx.font = 'bold 9px ui-monospace, SFMono-Regular, monospace';
              ctx.textAlign = 'left';
              ctx.fillText(`TP1 50% @ ${fmtAxisPrice(pz.tp1Price)}`, xStart + 8, yTp1 - 5);
              ctx.restore();
            }
          }
        }

        if (effSl !== null && Number.isFinite(effSl)) {
          const ySl = priceToY(effSl);
          const rTop = Math.min(yEntry, ySl);
          const rH = Math.max(Math.abs(ySl - yEntry), 2);
          ctx.fillStyle = isLight ? 'rgba(239, 68, 68, 0.17)' : 'rgba(244, 63, 94, 0.16)';
          ctx.fillRect(xStart, rTop, boxW, rH);
          ctx.strokeStyle = 'rgba(244, 63, 94, 0.55)';
          ctx.lineWidth = 1;
          ctx.strokeRect(xStart + 0.5, rTop + 0.5, Math.max(boxW - 1, 1), Math.max(rH - 1, 1));

          const slPts = Math.abs(pz.entryPrice - effSl);
          const slDollars = slPts * pz.qty * (pz.pointMultiplier || 1);
          if (rH >= 14 && boxW >= 95) {
            ctx.fillStyle = isLight ? '#b91c1c' : '#fda4af';
            ctx.font = 'bold 9.5px ui-monospace, SFMono-Regular, monospace';
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            ctx.fillText(
              `SL -${slPts.toFixed(2)} pts · -$${Math.round(slDollars).toLocaleString()}`,
              xStart + 8,
              rTop + Math.max(rH - 10, rH * 0.5),
            );
          }
        }

        // Crisp entry baseline inside holographic zone
        if (yEntry >= padTop && yEntry <= padTop + plotH) {
          ctx.strokeStyle = '#38bdf8';
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          ctx.moveTo(xStart, Math.round(yEntry) + 0.5);
          ctx.lineTo(xEnd, Math.round(yEntry) + 0.5);
          ctx.stroke();
        }
        ctx.restore();
      }
    }

    for (const pl of priceLines) {
      const lineId = pl.id || `${pl.label}-${pl.price}`;
      const effectivePrice =
        draggingLineOverride && draggingLineOverride.id === lineId ? draggingLineOverride.price : pl.price;
      const isHovered = hoveredPriceLineId === lineId || (draggingLineOverride?.id === lineId);
      if (pl.draggable) {
        if (!Number.isFinite(effectivePrice) || effectivePrice < chartStats.minP || effectivePrice > chartStats.maxP) continue;
        const ly = Math.round(priceToY(effectivePrice)) + 0.5;
        ctx.save();
        if (pl.dashed) ctx.setLineDash([6, 3]);
        ctx.strokeStyle = pl.color;
        ctx.lineWidth = isHovered ? 2.4 : 1.7;
        ctx.globalAlpha = 0.96;
        ctx.beginPath();
        ctx.moveTo(padLeft, ly);
        ctx.lineTo(rayRightX, ly);
        ctx.stroke();

        // Interactive TradingView-style drag tab flush inside candle plot (left of DOM)
        const tag = `⋮⋮ ${pl.label} ${fmtAxisPrice(effectivePrice)}${pl.subtitle ? ` · ${pl.subtitle}` : ''}`;
        ctx.font = 'bold 10px ui-monospace, SFMono-Regular, monospace';
        const tagW = ctx.measureText(tag).width + 14;
        const tagX = Math.min(candleRight, rayRightX) - tagW - 6;
        const tagY = ly - 10;
        ctx.setLineDash([]);
        ctx.fillStyle = pl.color;
        ctx.fillRect(tagX, tagY, tagW, 19);
        if (isHovered) {
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 1.2;
          ctx.strokeRect(tagX + 0.5, tagY + 0.5, tagW - 1, 18);
        }
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(tag, tagX + 7, ly);
        ctx.restore();
        usedGuideYs.push(ly);
      } else {
        drawGuideLine(effectivePrice, pl.label, pl.color, pl.dashed ? [5, 3] : [], 1.5, 0.92);
      }
    }



    // Anchor X (5 candles before current price) for DOM resting depth lines
    const liveBarX = candleLeft + (activeCandles.length - 1 - visibleWindow.leftEdgeIndex) * colW;
    const fiveBarZoneStartX = Math.max(candleLeft, Math.min(candleRight - 10, liveBarX - 5 * colW));

    // 2.8 GEX Display: Toggleable horizontal strike lines (highlights/zones behind candles & historic H·CW/H·PW/H·FLIP lines removed)
    if (gexVisible) {
      const renderLines = showGexLevelLines;
      const renderZones = false;
      const gexRankSet = new Set(gexLevelFilter.ranks);
      const strikeHideTol = Math.max(sideProfiles.gexStrikeStep * 0.15, 0.05);
      const isStrikeHidden = (px: number): boolean => {
        if (!gexLevelFilter.hiddenStrikes.length) return false;
        for (let hi = 0; hi < gexLevelFilter.hiddenStrikes.length; hi++) {
          if (Math.abs(gexLevelFilter.hiddenStrikes[hi] - px) <= strikeHideTol) return true;
        }
        return false;
      };
      const isFilterAllDefault =
        gexLevelFilter.showCw &&
        gexLevelFilter.showPw &&
        gexLevelFilter.showFlip &&
        gexLevelFilter.showGexPos &&
        gexLevelFilter.showGexNeg &&
        gexLevelFilter.showDexPos &&
        gexLevelFilter.showDexNeg &&
        gexLevelFilter.ranks.length === 7 &&
        gexLevelFilter.hiddenStrikes.length === 0;
      const allowRankedLevel = (entry: (typeof sideProfiles.allGexDailyRows)[number], metric: 'gex' | 'dex'): boolean => {
        if (isFilterAllDefault) return true;
        if (isStrikeHidden(entry.row.nq_strike)) return false;
        const rankBucket = entry.rank >= 7 ? 7 : entry.rank;
        const rankOk = gexRankSet.has(rankBucket);
        if (metric === 'gex') {
          const onlyWallsMode = !gexLevelFilter.showGexPos && !gexLevelFilter.showGexNeg;
          if (entry.isCw) return gexLevelFilter.showCw && (rankOk || onlyWallsMode);
          if (entry.isPw) return gexLevelFilter.showPw && (rankOk || onlyWallsMode);
          return rankOk && (entry.row.gex >= 0 ? gexLevelFilter.showGexPos : gexLevelFilter.showGexNeg);
        }
        return rankOk && (entry.row.dex >= 0 ? gexLevelFilter.showDexPos : gexLevelFilter.showDexNeg);
      };
      const spotRefWall =
        (!replayActive && panBars <= 0 && endTs === null && liveSpot > 0 ? liveSpot : vis[vis.length - 1]?.c) || 0;
      const activeSpotTol = Math.max(sideProfiles.binStep * 0.65, spotRefWall * 0.0006, 0.5);

      // Map visible candles by ET futures session day so historic & today's overlays can align cleanly
      const tfDurMs = timeframeDurationMs(timeframe);
      const curSessionDate = vis.length > 0 ? getFuturesSessionDayKey(vis[vis.length - 1].t) : '';
      const visDateRange = new Map<string, { minT: number; maxT: number }>();
      if (gexHistoricDays > 0 && vis.length > 0) {
        for (const bar of vis) {
          const dStr = getFuturesSessionDayKey(bar.t);
          const prevR = visDateRange.get(dStr);
          if (!prevR) visDateRange.set(dStr, { minT: bar.t, maxT: bar.t });
          else {
            if (bar.t < prevR.minT) prevR.minT = bar.t;
            if (bar.t > prevR.maxT) prevR.maxT = bar.t;
          }
        }
      }

      const priorMatchedDays =
        gexHistoricDays > 0 && vaultHistoryDays.length > 0
          ? vaultHistoryDays.filter((pt) => pt.date !== curSessionDate && visDateRange.has(pt.date))
          : [];
      const liveZoneLeftX = candleLeft;

      // A. Gapless Time-Sliced GEX & DEX Reaction Zones + Touch Interaction Markers + Wall/Flip Lines
      const showDexZoneLayer = effectiveShowDex && gexTrailCfg.showDexZones !== false;
      if (renderZones && (effectiveShowGex || showDexZoneLayer) && vis.length > 0) {
        const subColsPerBar = Math.max(1, Math.min(24, Math.floor(colW / 2.2)));
        const canProjectLiveTrailing =
          autoRefresh &&
          endTs === null &&
          !replayActive &&
          !isExternalBacktestChart &&
          activeGexFeedMode !== 'static' &&
          liveGexContext.delayedRows.length > 0;
        const sliceCacheKey = [
          symbol,
          timeframe,
          vis[0].t,
          vis[vis.length - 1].t,
          vis.length,
          gexFramesVersion,
          gexHistoricDays,
          vaultHistoryDays.length,
          endTs ?? '',
          replayActive ? 1 : 0,
          activeGexFeedMode,
          effectiveGex15m ? 1 : 0,
          effectiveGexDaily ? 1 : 0,
          effectiveDex15m ? 1 : 0,
          effectiveDexDaily ? 1 : 0,
          showDexZoneLayer ? 1 : 0,
          isExternalBacktestChart ? 1 : 0,
          subColsPerBar,
          liveGexContext.delayedRows.length,
          liveGexContext.staticRows.length,
          liveGexContext.rows.length,
          liveGexContext.delayedWalls.cw ?? 0,
          liveGexContext.delayedWalls.pw ?? 0,
          liveGexContext.delayedWalls.flip ?? 0,
          Math.round(liveGexContext.delayedWalls.netGex ?? 0),
          Math.round(liveGexContext.delayedWalls.netDex ?? 0),
          gexStabCfg.spotPct,
          gexStabCfg.wallPct,
          gexStabCfg.netGexPct,
          gexStabCfg.softRefreshSec,
          gexStabCfg.softSpotPct,
          gexStabCfg.softWallPct,
          gexStabCfg.softNetGexPct,
        ].join('|');

        let cachedZone = zoneSlicesCacheRef.current;
        if (!cachedZone || cachedZone.key !== sliceCacheKey) {
          const visStartMs = vis[0].t;
          const visEndMs = vis[vis.length - 1].t + tfDurMs;
          const causalEndLimit = endTs !== null ? endTs + tfDurMs : visEndMs + tfDurMs;
          const showTodayOnly = gexHistoricDays === 0 && !isExternalBacktestChart;

          const srcRank = (src: GexZoneFrame['source']) =>
            src === 'chain_refresh'
              ? 6
              : src === 'candle_close'
                ? 5
                : src === 'candle_mid'
                  ? 4
                  : src === '1s'
                    ? 3
                    : src === 'eod_archive'
                      ? 2.5
                      : src === 'vault' || src === 'deribit'
                        ? 2
                        : 1;

          const rawTimeFrames: GexZoneFrame[] = [];
          const dailyFrameByDay = new Map<string, GexZoneFrame>();

          for (const [dKey, df] of dailyFramesCacheRef.current) {
            if (df.t > causalEndLimit) continue;
            if (showTodayOnly && curSessionDate && dKey !== curSessionDate) continue;
            if (dKey === curSessionDate && !effectiveGexDaily && !effectiveDexDaily && !isExternalBacktestChart) continue;
            if (visDateRange.has(dKey)) {
              dailyFrameByDay.set(dKey, df);
            }
          }

          const framesList = gexZoneFramesRef.current;
          const winHiTs = Math.min(visEndMs + tfDurMs, causalEndLimit);
          const startFrameIdx = lowerBoundGexFrame(framesList, visStartMs - tfDurMs);
          for (let fi = startFrameIdx; fi < framesList.length; fi++) {
            const f = framesList[fi];
            if (!f) continue;
            if (f.t > winHiTs) break;
            if (showTodayOnly && curSessionDate) {
              const dKey = getFuturesSessionDayKey(f.t);
              if (dKey !== curSessionDate) continue;
            }
            if (f.feed === '15M' && !effectiveGex15m && !effectiveDex15m) continue;
            if (f.feed === 'DAILY' && !effectiveGexDaily && !effectiveDexDaily && !isExternalBacktestChart) continue;
            rawTimeFrames.push(f);
          }

          for (const pt of priorMatchedDays) {
            if (dailyFrameByDay.has(pt.date) || !pt.gex_levels_top.length) continue;
            const daySpan = visDateRange.get(pt.date);
            if (!daySpan || daySpan.minT > causalEndLimit) continue;
            dailyFrameByDay.set(pt.date, {
              t: daySpan.minT,
              feed: 'DAILY',
              source: 'vault',
              spot: spotRefWall,
              net_gex: pt.net_gex ?? 0,
              net_dex: pt.net_dex ?? 0,
              call_wall_nq: pt.call_wall_nq,
              put_wall_nq: pt.put_wall_nq,
              gamma_flip_nq: pt.gamma_flip_nq,
              strikes: pt.gex_levels_top.map((r) => ({ s: r.nq_strike, g: r.gex, d: r.dex })),
            });
          }

          const dayPeakGexMapLocal = new Map<string, number>();
          const dayPeakDexMapLocal = new Map<string, number>();
          const noteDayPeak = (dayKey: string, g: number, d?: number) => {
            const ag = Math.abs(g || 0);
            if (ag > (dayPeakGexMapLocal.get(dayKey) || 0)) dayPeakGexMapLocal.set(dayKey, ag);
            const ad = Math.abs(d || 0);
            if (ad > (dayPeakDexMapLocal.get(dayKey) || 0)) dayPeakDexMapLocal.set(dayKey, ad);
          };
          for (const f of rawTimeFrames) {
            const dKey = getFuturesSessionDayKey(f.t);
            for (const st of f.strikes) noteDayPeak(dKey, st.g, st.d);
          }
          for (const [dKey, df] of dailyFrameByDay) {
            for (const st of df.strikes) noteDayPeak(dKey, st.g, st.d);
          }
          if (curSessionDate) {
            for (const r of sideProfiles.visibleGexRows) noteDayPeak(curSessionDate, r.gex, r.dex);
          }

          const framesByBar = new Map<number, GexZoneFrame[]>();
          let bCursor = 0;
          for (const f of rawTimeFrames) {
            while (bCursor + 1 < vis.length && f.t >= vis[bCursor].t + tfDurMs) {
              bCursor += 1;
            }
            const bar = vis[bCursor];
            if (f.t >= bar.t && f.t < bar.t + tfDurMs) {
              const arr = framesByBar.get(bCursor);
              if (arr) arr.push(f);
              else framesByBar.set(bCursor, [f]);
            }
          }

          const buildMergedStrikes = (bucketFrames: GexZoneFrame[], dayDailyFrame?: GexZoneFrame) => {
            let chosen15: GexZoneFrame | null = null;
            let chosenDaily: GexZoneFrame | null = dayDailyFrame ?? null;
            for (const bf of bucketFrames) {
              const bfSec = Math.floor(bf.t / 1000);
              if (bf.feed === '15M') {
                const cSec = chosen15 ? Math.floor(chosen15.t / 1000) : -1;
                if (!chosen15 || bfSec > cSec || (bfSec === cSec && srcRank(bf.source) >= srcRank(chosen15.source))) {
                  chosen15 = bf;
                }
              } else {
                const dSec = chosenDaily ? Math.floor(chosenDaily.t / 1000) : -1;
                if (!chosenDaily || bfSec > dSec || (bfSec === dSec && srcRank(bf.source) >= srcRank(chosenDaily.source))) {
                  chosenDaily = bf;
                }
              }
            }
            const use15 = Boolean(chosen15 && (effectiveGex15m || effectiveDex15m || activeGexFeedMode !== 'static'));
            const chosen = use15 ? chosen15! : chosenDaily!;
            const strikeMap = new Map<number, { g: number; d: number }>();

            if (use15 && chosen15) {
              for (const st of chosen15.strikes) {
                const sk = Math.round(st.s * 100);
                strikeMap.set(sk, { g: st.g, d: st.d ?? 0 });
              }
              if (chosenDaily && showDexZoneLayer) {
                for (const st of chosenDaily.strikes) {
                  if (st.d === undefined) continue;
                  const sk = Math.round(st.s * 100);
                  const prev = strikeMap.get(sk);
                  if (prev && prev.d === 0) {
                    prev.d = st.d;
                  }
                }
              }
            } else if (chosenDaily) {
              for (const st of chosenDaily.strikes) {
                const sk = Math.round(st.s * 100);
                strikeMap.set(sk, { g: st.g, d: st.d ?? 0 });
              }
            }

            const strikes = [...strikeMap.entries()].map(([sk, val]) => ({
              s: sk / 100,
              g: val.g,
              d: val.d,
            }));
            return {
              source: chosen.source,
              t: chosen.t,
              cw: chosen.call_wall_nq,
              pw: chosen.put_wall_nq,
              flip: chosen.gamma_flip_nq,
              strikes,
            };
          };

          const items: NonNullable<typeof zoneSlicesCacheRef.current>['items'] = [];
          type MergedStrikeSlice = {
            source: GexZoneFrame['source'];
            t: number;
            cw: number | null;
            pw: number | null;
            flip: number | null;
            strikes: Array<{ s: number; g: number; d: number }>;
          };

          const buildLiveFallbackSlice = (): MergedStrikeSlice | null => {
            const liveRows = [
              ...(effectiveGex15m || effectiveDex15m ? liveGexContext.delayedRows : []),
              ...(effectiveGexDaily || effectiveDexDaily || isExternalBacktestChart ? liveGexContext.staticRows : []),
              ...(liveGexContext.delayedRows.length === 0 && liveGexContext.staticRows.length === 0 ? liveGexContext.rows : []),
            ];
            if (!liveRows.length) return null;
            const sMap = new Map<number, { g: number; d: number }>();
            for (const r of liveRows) {
              const sk = Math.round(r.nq_strike * 100);
              if (!sMap.has(sk)) sMap.set(sk, { g: r.gex, d: r.dex });
            }
            return {
              source: '1s',
              t: vis[vis.length - 1]?.t ?? Date.now(),
              cw: effectiveGex15m ? liveGexContext.delayedWalls.cw : liveGexContext.staticWalls.cw ?? liveGexContext.effCallWall,
              pw: effectiveGex15m ? liveGexContext.delayedWalls.pw : liveGexContext.staticWalls.pw ?? liveGexContext.effPutWall,
              flip: effectiveGex15m ? liveGexContext.delayedWalls.flip : liveGexContext.staticWalls.flip ?? liveGexContext.effGammaFlip,
              strikes: [...sMap.entries()].map(([sk, val]) => ({ s: sk / 100, g: val.g, d: val.d })),
            };
          };

          const liveFallbackSlice = buildLiveFallbackSlice();

          // Find earliest valid frame in visible window so leading blank bars are seamlessly backfilled (zero left-side holes)
          let firstAvailableSlice: MergedStrikeSlice | null = null;
          for (let bi = 0; bi < vis.length; bi++) {
            const bf = framesByBar.get(bi);
            if (bf && bf.length > 0) {
              const m = buildMergedStrikes(bf, dailyFrameByDay.get(getFuturesSessionDayKey(vis[bi].t)));
              if (m.strikes.length > 0) {
                firstAvailableSlice = m;
                break;
              }
            }
            const df = dailyFrameByDay.get(getFuturesSessionDayKey(vis[bi].t));
            if (df && df.strikes.length > 0) {
              firstAvailableSlice = {
                source: df.source,
                t: df.t,
                cw: df.call_wall_nq,
                pw: df.put_wall_nq,
                flip: df.gamma_flip_nq,
                strikes: df.strikes.map((st) => ({ s: Math.round(st.s * 100) / 100, g: st.g, d: st.d ?? 0 })),
              };
              break;
            }
          }
          if (!firstAvailableSlice && liveFallbackSlice) {
            firstAvailableSlice = liveFallbackSlice;
          }

          let lastValidSlice: MergedStrikeSlice | null = firstAvailableSlice;
          if (firstAvailableSlice) {
            for (const st of firstAvailableSlice.strikes) {
              noteDayPeak(getFuturesSessionDayKey(vis[0].t), st.g, st.d);
            }
          }

          for (let bi = 0; bi < vis.length; bi++) {
            const bar = vis[bi];
            const dayKey = getFuturesSessionDayKey(bar.t);
            const dayDailyFrame = dailyFrameByDay.get(dayKey);
            const barFrames = framesByBar.get(bi);

            if (barFrames && barFrames.length > 0) {
              const bySub = new Map<number, GexZoneFrame[]>();
              for (const f of barFrames) {
                const frac = Math.max(0, Math.min(0.9999, (f.t - bar.t) / Math.max(tfDurMs, 1)));
                const subIdx = Math.min(subColsPerBar - 1, Math.floor(frac * subColsPerBar));
                const arr = bySub.get(subIdx);
                if (arr) arr.push(f);
                else bySub.set(subIdx, [f]);
              }

              if (bi === vis.length - 1 && canProjectLiveTrailing) {
                const nowLiveMs = Date.now();
                if (nowLiveMs >= bar.t && nowLiveMs < bar.t + tfDurMs * 1.5) {
                  const liveFrac = Math.max(0, Math.min(0.9999, (nowLiveMs - bar.t) / Math.max(tfDurMs, 1)));
                  const liveSubIdx = Math.min(subColsPerBar - 1, Math.floor(liveFrac * subColsPerBar));
                  const liveTrailFrame: GexZoneFrame = {
                    t: nowLiveMs,
                    feed: '15M',
                    source: '1s',
                    spot: liveGexContext.curSpot,
                    net_gex: liveGexContext.delayedWalls.netGex ?? 0,
                    net_dex: liveGexContext.delayedWalls.netDex ?? 0,
                    call_wall_nq: liveGexContext.delayedWalls.cw,
                    put_wall_nq: liveGexContext.delayedWalls.pw,
                    gamma_flip_nq: liveGexContext.delayedWalls.flip,
                    strikes: liveGexContext.delayedRows.slice(0, 160).map((r) => ({ s: r.nq_strike, g: r.gex, d: r.dex })),
                  };
                  const existingAtLive = bySub.get(liveSubIdx);
                  if (existingAtLive) existingAtLive.push(liveTrailFrame);
                  else bySub.set(liveSubIdx, [liveTrailFrame]);
                  for (const st of liveTrailFrame.strikes) noteDayPeak(dayKey, st.g, st.d);
                }
              }

              const subIndices = [...bySub.keys()].sort((a, b) => a - b);
              let pushedForBar = false;
              for (let si = 0; si < subIndices.length; si++) {
                const subIdx = subIndices[si];
                const merged = buildMergedStrikes(bySub.get(subIdx)!, dayDailyFrame);
                if (!merged.strikes.length) continue;
                pushedForBar = true;
                lastValidSlice = merged;
                const nextSubIdx = si + 1 < subIndices.length ? subIndices[si + 1] : subColsPerBar;
                items.push({
                  barIdx: bi,
                  isFirstSub: si === 0,
                  subFrac0: subIdx / subColsPerBar,
                  subFrac1: nextSubIdx / subColsPerBar,
                  t: merged.t,
                  dayKey,
                  source: merged.source,
                  cw: merged.cw,
                  pw: merged.pw,
                  flip: merged.flip,
                  strikes: merged.strikes,
                });
              }
              if (!pushedForBar && lastValidSlice) {
                for (const st of lastValidSlice.strikes) noteDayPeak(dayKey, st.g, st.d);
                items.push({
                  barIdx: bi,
                  isFirstSub: true,
                  subFrac0: 0,
                  subFrac1: 1,
                  t: bar.t,
                  dayKey,
                  source: lastValidSlice.source,
                  cw: lastValidSlice.cw,
                  pw: lastValidSlice.pw,
                  flip: lastValidSlice.flip,
                  strikes: lastValidSlice.strikes,
                });
              }
            } else if (bi === vis.length - 1 && liveFallbackSlice && (!endTs || dayKey === curSessionDate || isExternalBacktestChart)) {
              lastValidSlice = liveFallbackSlice;
              for (const st of liveFallbackSlice.strikes) noteDayPeak(dayKey, st.g, st.d);
              items.push({
                barIdx: bi,
                isFirstSub: true,
                subFrac0: 0,
                subFrac1: 1,
                t: bar.t,
                dayKey,
                source: liveFallbackSlice.source,
                cw: liveFallbackSlice.cw,
                pw: liveFallbackSlice.pw,
                flip: liveFallbackSlice.flip,
                strikes: liveFallbackSlice.strikes,
              });
            } else if (
              dayDailyFrame &&
              dayDailyFrame.strikes.length > 0 &&
              (dayKey !== curSessionDate || activeGexFeedMode === 'static' || isExternalBacktestChart)
            ) {
              const dfStrikes = dayDailyFrame.strikes.map((st) => ({ s: Math.round(st.s * 100) / 100, g: st.g, d: st.d ?? 0 }));
              lastValidSlice = {
                source: dayDailyFrame.source,
                t: dayDailyFrame.t,
                cw: dayDailyFrame.call_wall_nq,
                pw: dayDailyFrame.put_wall_nq,
                flip: dayDailyFrame.gamma_flip_nq,
                strikes: dfStrikes,
              };
              for (const st of dfStrikes) noteDayPeak(dayKey, st.g, st.d);
              items.push({
                barIdx: bi,
                isFirstSub: true,
                subFrac0: 0,
                subFrac1: 1,
                t: bar.t,
                dayKey,
                source: dayDailyFrame.source,
                cw: dayDailyFrame.call_wall_nq,
                pw: dayDailyFrame.put_wall_nq,
                flip: dayDailyFrame.gamma_flip_nq,
                strikes: dfStrikes,
              });
            } else if (lastValidSlice && lastValidSlice.strikes.length > 0) {
              // Fill every blank/unrecorded candle bar cleanly with the nearest valid GEX/DEX slice so there are zero visual holes
              for (const st of lastValidSlice.strikes) noteDayPeak(dayKey, st.g, st.d);
              items.push({
                barIdx: bi,
                isFirstSub: true,
                subFrac0: 0,
                subFrac1: 1,
                t: bar.t,
                dayKey,
                source: lastValidSlice.source,
                cw: lastValidSlice.cw,
                pw: lastValidSlice.pw,
                flip: lastValidSlice.flip,
                strikes: lastValidSlice.strikes,
              });
            }
          }

          // Apply the user's Movement Thresholds live across the visible ribbon sequence so presets immediately transform the chart
          let stabilizedItems = items;
          let stepCount = 0;
          if (items.length > 1) {
            const spotT = gexStabCfg.spotPct / 100;
            const wallT = gexStabCfg.wallPct / 100;
            const netT = gexStabCfg.netGexPct / 100;
            const softSpotT = gexStabCfg.softSpotPct / 100;
            const softWallT = gexStabCfg.softWallPct / 100;
            const softNetT = gexStabCfg.softNetGexPct / 100;
            const softMs = gexStabCfg.softRefreshSec * 1000;
            const isPureLiveRibbon = spotT <= 0 && wallT <= 0 && netT <= 0;

            const sumAbsGex = (strikes: Array<{ g: number }>) => {
              let total = 0;
              for (let si = 0; si < strikes.length; si++) total += Math.abs(strikes[si].g || 0);
              return total;
            };
            const movedBy = (a: number | null, b: number | null, base: number, pct: number) => {
              if (a === null && b === null) return false;
              if (a === null || b === null) return true;
              return Math.abs(a - b) / Math.max(base, 1) >= pct;
            };

            let anchorItem = items[0];
            let anchorSpot = vis[anchorItem.barIdx]?.c || spotRefWall || 1;
            let anchorNet = Math.max(sumAbsGex(anchorItem.strikes), 1);
            stabilizedItems = [anchorItem];

            for (let ii = 1; ii < items.length; ii++) {
              const cur = items[ii];
              const curSpot = vis[cur.barIdx]?.c || anchorSpot;
              const baseS = Math.max(anchorSpot, curSpot, 1);
              const spotShift = Math.abs(curSpot - anchorSpot) / baseS;
              const curNet = sumAbsGex(cur.strikes);
              const netShift = Math.abs(curNet - anchorNet) / anchorNet;
              const wallChanged =
                cur.cw !== anchorItem.cw || cur.pw !== anchorItem.pw || cur.flip !== anchorItem.flip;
              const imm =
                isPureLiveRibbon ||
                (spotT > 0 && spotShift >= spotT) ||
                (netT > 0 && netShift >= netT) ||
                (wallT > 0 &&
                  (movedBy(cur.cw, anchorItem.cw, baseS, wallT) ||
                    movedBy(cur.pw, anchorItem.pw, baseS, wallT) ||
                    movedBy(cur.flip, anchorItem.flip, baseS, wallT)));
              const soft =
                !isPureLiveRibbon &&
                cur.t - anchorItem.t >= softMs &&
                ((softSpotT > 0 && spotShift >= softSpotT) ||
                  (softNetT > 0 && netShift >= softNetT) ||
                  (softWallT > 0 &&
                    (movedBy(cur.cw, anchorItem.cw, baseS, softWallT) ||
                      movedBy(cur.pw, anchorItem.pw, baseS, softWallT) ||
                      movedBy(cur.flip, anchorItem.flip, baseS, softWallT))));
              if (imm || soft) {
                if (wallChanged || spotShift > 0.0001 || netShift > 0.005) stepCount += 1;
                anchorItem = cur;
                anchorSpot = curSpot;
                anchorNet = Math.max(curNet, 1);
                stabilizedItems.push(cur);
              } else {
                stabilizedItems.push({
                  ...cur,
                  source: anchorItem.source,
                  cw: anchorItem.cw,
                  pw: anchorItem.pw,
                  flip: anchorItem.flip,
                  strikes: anchorItem.strikes,
                });
              }
            }
          }
          if (gexStepStatsRef.current.steps !== stepCount || gexStepStatsRef.current.total !== items.length) {
            gexStepStatsRef.current = { steps: stepCount, total: items.length };
            queueMicrotask(() => setGexStepStats({ steps: stepCount, total: items.length }));
          }

          cachedZone = {
            key: sliceCacheKey,
            dayPeakGexMap: dayPeakGexMapLocal,
            dayPeakDexMap: dayPeakDexMapLocal,
            items: stabilizedItems,
          };
          zoneSlicesCacheRef.current = cachedZone;
        }

        const dayPeakGexMap = cachedZone.dayPeakGexMap;
        const dayPeakDexMap = cachedZone.dayPeakDexMap;

        interface RenderedStrike {
          s: number;
          g: number;
          d: number;
        }
        interface RenderedSlice {
          x0: number;
          x1: number;
          xMid: number;
          barIdx: number;
          t: number;
          dayKey: string;
          source: GexZoneFrame['source'];
          cw: number | null;
          pw: number | null;
          flip: number | null;
          strikes: RenderedStrike[];
        }

        const barBoundsLeft: number[] = new Array(vis.length);
        const barBoundsRight: number[] = new Array(vis.length);
        let prevBarLeftEnd = candleLeft;
        for (let bi = 0; bi < vis.length; bi++) {
          const barCx = tsToX(vis[bi].t);
          const rawLeft = Math.max(prevBarLeftEnd, Math.round(barCx - colW * 0.5));
          const rawRight = Math.min(candleRight, Math.round(barCx + colW * 0.5));
          barBoundsLeft[bi] = rawLeft;
          barBoundsRight[bi] = rawRight;
          if (rawRight > rawLeft) prevBarLeftEnd = rawRight;
        }

        const slices: RenderedSlice[] = [];
        for (let k = 0; k < cachedZone.items.length; k++) {
          const it = cachedZone.items[k];
          const rawLeft = barBoundsLeft[it.barIdx];
          const rawRight = barBoundsRight[it.barIdx];
          if (rawRight <= rawLeft) continue;
          const barW = rawRight - rawLeft;
          const x0 = it.isFirstSub ? rawLeft : Math.max(rawLeft, Math.round(rawLeft + it.subFrac0 * barW));
          const x1 = Math.min(rawRight, Math.round(rawLeft + it.subFrac1 * barW));
          if (x1 <= x0) continue;
          slices.push({
            x0,
            x1,
            xMid: 0.5 * (x0 + x1),
            barIdx: it.barIdx,
            t: it.t,
            dayKey: it.dayKey,
            source: it.source,
            cw: it.cw,
            pw: it.pw,
            flip: it.flip,
            strikes: it.strikes,
          });
        }

        // Stitch adjacent horizontal slices tightly within the same recorded run (no gaps inside active runs, without bridging across blank unrecorded gaps)
        for (let si = 0; si + 1 < slices.length; si++) {
          const cur = slices[si];
          const nxt = slices[si + 1];
          const gapPx = nxt.x0 - cur.x1;
          const isAdj = cur.dayKey === nxt.dayKey ? nxt.barIdx - cur.barIdx <= 1 : nxt.barIdx - cur.barIdx <= 2;
          if (isAdj && gapPx > 0 && gapPx <= Math.max(colW * 1.15, 36)) {
            cur.x1 = nxt.x0;
            cur.xMid = 0.5 * (cur.x0 + cur.x1);
          }
        }

        // Reaction-zone corridor half-width (sized specifically to the actionable reaction zone around each strike)
        const baseReactionSpot = Math.max(spotRefWall, vis[vis.length - 1]?.c || 0, 1);
        const reactionHalf = Math.min(
          Math.max(sideProfiles.gexStrikeStep * 0.36, baseReactionSpot * 0.00075, sideProfiles.binStep * 0.55),
          Math.max(sideProfiles.gexStrikeStep * 0.45, sideProfiles.binStep * 0.9),
        );

        // Paint clipped seamless GEX + DEX Reaction Heatmap columns (zero per-strike string allocations)
        ctx.save();
        ctx.beginPath();
        ctx.rect(candleLeft, padTop, candleRight - candleLeft, plotH);
        ctx.clip();

        // Coalesce contiguous horizontal heatmap spans per strike & layer, then batch-fill by (color, alpha)
        type HeatRectRun = { x0: number; x1: number; y: number; h: number; hex: string; alpha: number };
        const layerActiveRuns: Array<Map<number, HeatRectRun>> = [
          new Map(),
          new Map(),
          new Map(),
          new Map(),
          new Map(),
        ];
        const layerBuckets: Array<Map<string, { hex: string; alpha: number; rects: number[] }>> = [
          new Map(),
          new Map(),
          new Map(),
          new Map(),
          new Map(),
        ];
        const flushHeatRun = (layerIdx: number, run: HeatRectRun) => {
          const styleKey = `${run.hex}|${run.alpha}`;
          let bucket = layerBuckets[layerIdx].get(styleKey);
          if (!bucket) {
            bucket = { hex: run.hex, alpha: run.alpha, rects: [] };
            layerBuckets[layerIdx].set(styleKey, bucket);
          }
          bucket.rects.push(run.x0, run.y, run.x1 - run.x0, run.h);
        };
        const pushHeatRect = (layerIdx: number, strikeKey: number, x0: number, x1: number, y: number, h: number, hex: string, rawAlpha: number) => {
          const alpha = Math.round(rawAlpha * 100) / 100;
          if (alpha <= 0) return;
          const activeMap = layerActiveRuns[layerIdx];
          const prev = activeMap.get(strikeKey);
          if (prev && prev.hex === hex && prev.alpha === alpha && prev.y === y && prev.h === h && x0 <= prev.x1 + 0.75 && x1 >= prev.x0) {
            if (x1 > prev.x1) prev.x1 = x1;
            return;
          }
          if (prev) flushHeatRun(layerIdx, prev);
          activeMap.set(strikeKey, { x0, x1, y, h, hex, alpha });
        };

        for (const sl of slices) {
          const dayPeakGex = Math.max(dayPeakGexMap.get(sl.dayKey) || 1, 1);
          const dayPeakDex = Math.max(dayPeakDexMap.get(sl.dayKey) || 1, 1);
          const colWidthPx = sl.x1 - sl.x0;
          if (colWidthPx < 1) continue;

          let gexSliceRankMap: Map<number, number> | null = null;
          let dexSliceRankMap: Map<number, number> | null = null;
          if (!isFilterAllDefault) {
            if (effectiveShowGex) {
              gexSliceRankMap = new Map();
              const gs = sl.strikes.filter((x) => Number.isFinite(x.g) && Math.abs(x.g) > 1e-6).sort((a, b) => Math.abs(b.g) - Math.abs(a.g));
              for (let ri = 0; ri < gs.length; ri++) gexSliceRankMap.set(gs[ri].s, ri + 1);
            }
            if (showDexZoneLayer) {
              dexSliceRankMap = new Map();
              const ds = sl.strikes.filter((x) => Number.isFinite(x.d) && Math.abs(x.d) > 1e-6).sort((a, b) => Math.abs(b.d) - Math.abs(a.d));
              for (let ri = 0; ri < ds.length; ri++) dexSliceRankMap.set(ds[ri].s, ri + 1);
            }
          }
          const cwTolSl = Math.max(sideProfiles.gexStrikeStep * 0.25, 0.5);
          const onlyWallsMode = !gexLevelFilter.showGexPos && !gexLevelFilter.showGexNeg;

          for (const st of sl.strikes) {
            if (!Number.isFinite(st.s)) continue;
            if (!isFilterAllDefault && isStrikeHidden(st.s)) continue;
            const pTop = st.s + reactionHalf;
            const pBot = st.s - reactionHalf;
            if (pTop < chartStats.minP || pBot > chartStats.maxP) continue;

            const rawYTop = priceToY(pTop);
            const rawYBot = priceToY(pBot);
            const rawH = Math.abs(rawYBot - rawYTop);
            const bandH = Math.max(4, Math.min(34, rawH));
            const yMid = 0.5 * (rawYTop + rawYBot);
            const yTop = yMid - bandH * 0.5;
            if (yTop + bandH < padTop || yTop > padTop + plotH) continue;

            // 1) Signed GEX Reaction Band (Emerald +GEX / Rose -GEX)
            let allowGexBand = effectiveShowGex && Number.isFinite(st.g);
            if (allowGexBand && !isFilterAllDefault) {
              const gRank = gexSliceRankMap?.get(st.s) ?? 999;
              const gRankOk = gexRankSet.has(gRank >= 7 ? 7 : gRank);
              const isCwSl = sl.cw !== null && Math.abs(st.s - sl.cw) <= cwTolSl;
              const isPwSl = sl.pw !== null && Math.abs(st.s - sl.pw) <= cwTolSl;
              if (isCwSl) allowGexBand = gexLevelFilter.showCw && (gRankOk || onlyWallsMode);
              else if (isPwSl) allowGexBand = gexLevelFilter.showPw && (gRankOk || onlyWallsMode);
              else allowGexBand = gRankOk && (st.g >= 0 ? gexLevelFilter.showGexPos : gexLevelFilter.showGexNeg);
            }
            const gNorm = allowGexBand ? Math.min(1, Math.abs(st.g) / dayPeakGex) : 0;
            const sKey = Math.round(st.s * 100);
            if (gNorm >= 0.015) {
              const isPos = st.g >= 0;
              const lum = Math.pow(gNorm, 0.78);
              const alpha = 0.05 + lum * 0.62;
              const gHex = isPos
                ? gNorm >= 0.8
                  ? '#6ee7b7'
                  : gNorm >= 0.42
                    ? '#34d399'
                    : '#10b981'
                : gNorm >= 0.8
                  ? '#fca5a5'
                  : gNorm >= 0.42
                    ? '#f87171'
                    : '#ef4444';

              pushHeatRect(0, sKey, sl.x0, sl.x1, yTop, bandH, gHex, alpha * 0.42);

              const coreH = Math.max(2, bandH * 0.54);
              pushHeatRect(1, sKey, sl.x0, sl.x1, yMid - coreH * 0.5, coreH, gHex, alpha);

              if (gNorm >= 0.68) {
                pushHeatRect(2, sKey, sl.x0, sl.x1, yMid - 1, 2, isPos ? '#a7f3d0' : '#fecaca', Math.min(0.96, 0.4 + gNorm * 0.54));
              }
            }

            // 2) Signed DEX Reaction Band (Cyan +DEX / Violet -DEX)
            let allowDexBand = showDexZoneLayer && Number.isFinite(st.d);
            if (allowDexBand && !isFilterAllDefault) {
              const dRank = dexSliceRankMap?.get(st.s) ?? 999;
              const dRankOk = gexRankSet.has(dRank >= 7 ? 7 : dRank);
              allowDexBand = dRankOk && (st.d >= 0 ? gexLevelFilter.showDexPos : gexLevelFilter.showDexNeg);
            }
            const dNorm = allowDexBand ? Math.min(1, Math.abs(st.d) / dayPeakDex) : 0;
            if (dNorm >= 0.02) {
              const isPosDex = st.d >= 0;
              const dLum = Math.pow(dNorm, 0.8);
              const dAlpha = 0.05 + dLum * 0.52;
              const dHex = isPosDex
                ? dNorm >= 0.78
                  ? '#7dd3fc'
                  : '#38bdf8'
                : dNorm >= 0.78
                  ? '#c4b5fd'
                  : '#a78bfa';
              if (gNorm >= 0.015) {
                const subH = Math.max(2, Math.min(6, bandH * 0.28));
                pushHeatRect(4, sKey, sl.x0, sl.x1, yTop + bandH - subH, subH, dHex, Math.min(0.88, dAlpha + 0.14));
              } else {
                const dexBandH = Math.max(4, Math.min(28, rawH * 0.88));
                const dexTop = yMid - dexBandH * 0.5;
                pushHeatRect(3, sKey, sl.x0, sl.x1, dexTop, dexBandH, dHex, dAlpha * 0.42);
                const dexCoreH = Math.max(2, dexBandH * 0.52);
                pushHeatRect(4, sKey, sl.x0, sl.x1, yMid - dexCoreH * 0.5, dexCoreH, dHex, dAlpha);
              }
            }
          }
        }
        for (let l = 0; l < 5; l++) {
          for (const run of layerActiveRuns[l].values()) {
            flushHeatRun(l, run);
          }
          for (const bucket of layerBuckets[l].values()) {
            ctx.fillStyle = bucket.hex;
            ctx.globalAlpha = bucket.alpha;
            const r = bucket.rects;
            for (let i = 0; i < r.length; i += 4) {
              ctx.fillRect(r[i], r[i + 1], r[i + 2], r[i + 3]);
            }
          }
        }
        ctx.globalAlpha = 1;
        ctx.restore();
      }

      // B. Batched Horizontal Wall Rays + Deferred Pill Badges + Historic Recorded Vault Lines
      const drawnRayYs: number[] = [];
      const rayBatches = new Map<
        string,
        { color: string; dash: number[]; lineWidth: number; alpha: number; segs: Array<[number, number]> }
      >();
      const rayBadges: Array<{
        xStart: number;
        ly: number;
        badgeTxt: string;
        lineColor: string;
        textColor: string;
        isSpotInside: boolean;
      }> = [];
      const drawWallRay = (
        p: number | null,
        label: string,
        lineColor: string,
        textColor: string,
        dash: number[],
        lineWidth: number,
        alpha: number,
        xStart = liveZoneLeftX,
      ) => {
        if (p === null || !Number.isFinite(p) || p < chartStats.minP || p > chartStats.maxP) return;
        const ly = Math.round(priceToY(p)) + 0.5;
        if (ly < padTop + 8 || ly > padTop + plotH - 8) return;
        const isSpotInside = spotRefWall > 0 && Math.abs(spotRefWall - p) <= activeSpotTol;
        const labelOverlap = drawnRayYs.some((uy) => Math.abs(uy - ly) < 17);
        drawnRayYs.push(ly);

        const effLw = isSpotInside ? Math.max(lineWidth + 0.7, 2.0) : lineWidth;
        const effAlpha = isSpotInside ? 0.98 : alpha;
        const batchKey = `${lineColor}|${dash.join(',')}|${effLw}|${effAlpha}`;
        let batch = rayBatches.get(batchKey);
        if (!batch) {
          batch = { color: lineColor, dash, lineWidth: effLw, alpha: effAlpha, segs: [] };
          rayBatches.set(batchKey, batch);
        }
        batch.segs.push([xStart, ly]);

        if (!labelOverlap && showWallLines && label) {
          rayBadges.push({
            xStart,
            ly,
            badgeTxt: isSpotInside ? `● ${label}` : label,
            lineColor,
            textColor,
            isSpotInside,
          });
        }
      };

      const flushWallRays = () => {
        if (rayBatches.size === 0 && rayBadges.length === 0) return;
        ctx.save();
        for (const batch of rayBatches.values()) {
          ctx.setLineDash(batch.dash);
          ctx.strokeStyle = batch.color;
          ctx.lineWidth = batch.lineWidth;
          ctx.globalAlpha = batch.alpha;
          ctx.beginPath();
          for (let i = 0; i < batch.segs.length; i++) {
            const [xs, ly] = batch.segs[i];
            ctx.moveTo(xs, ly);
            ctx.lineTo(rayRightX, ly);
          }
          ctx.stroke();
        }
        if (rayBadges.length > 0) {
          const badgeFont = 'bold 10px ui-monospace, SFMono-Regular, monospace';
          ctx.setLineDash([]);
          ctx.globalAlpha = 1;
          ctx.font = badgeFont;
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          const padX = 6;
          const badgeH = 16;
          for (let i = 0; i < rayBadges.length; i++) {
            const b = rayBadges[i];
            const tw = measureCached(badgeFont, b.badgeTxt);
            const bx = Math.max(candleLeft + 8, Math.min(rayRightX - tw - padX * 2 - 6, b.xStart + 8));
            const by = Math.max(padTop + 2, Math.min(padTop + plotH - badgeH - 2, b.ly - badgeH - 2));
            ctx.fillStyle = isLight ? 'rgba(255, 255, 255, 0.94)' : 'rgba(9, 13, 21, 0.92)';
            ctx.beginPath();
            ctx.roundRect(bx, by, tw + padX * 2, badgeH, 3);
            ctx.fill();
            ctx.strokeStyle = b.lineColor;
            ctx.lineWidth = b.isSpotInside ? 1.5 : 1;
            ctx.stroke();
            ctx.fillStyle = b.textColor;
            ctx.fillText(b.badgeTxt, bx + padX, by + badgeH * 0.5);
          }
        }
        ctx.restore();
        rayBatches.clear();
        rayBadges.length = 0;
      };

      // Draw horizontal GEX / DEX level rays color-coded to candle colorway.
      // When a butterfly wing for that feed is visible, its CW/PW/FLIP badges are drawn prominently directly to the LEFT of that butterfly wing (avoiding duplicate far-left pills).
      const hasDailyWing = Boolean(
        showGexDeltaCol &&
          gexVisible &&
          chartButterflyGrid &&
          ([0, 1, 2] as const).some(
            (si) =>
              chartButterflyGrid.wings[si]?.kind === 'greek' &&
              chartButterflyGrid.wings[si]?.meta.feed === 'daily' &&
              layout.wingWidths[si] > 0,
          ),
      );
      const has15mWing = Boolean(
        showGexDeltaCol &&
          gexVisible &&
          chartButterflyGrid &&
          ([0, 1, 2] as const).some(
            (si) =>
              chartButterflyGrid.wings[si]?.kind === 'greek' &&
              chartButterflyGrid.wings[si]?.meta.feed === '15m' &&
              layout.wingWidths[si] > 0,
          ),
      );

      if (renderLines && effectiveGexDaily) {
        const orderedGexDaily = [...sideProfiles.allGexDailyRows]
          .filter((entry) => allowRankedLevel(entry, 'gex'))
          .sort((a, b) => a.rank - b.rank);
        for (const entry of orderedGexDaily) {
          const val = entry.row.gex;
          const isPos = val >= 0;
          const isMajor = entry.isCw || entry.isPw || entry.rank <= 6;
          // CW = down-candle color (red normally), PW = up-candle color (green normally), other +GEX/-GEX match polarity
          const lineCol = entry.isCw ? gexCallLineCol : entry.isPw ? gexPutLineCol : isPos ? gexPutLineCol : gexCallLineCol;
          const textCol = entry.isCw ? gexCallTextCol : entry.isPw ? gexPutTextCol : isPos ? gexPutTextCol : gexCallTextCol;
          const label = hasDailyWing
            ? ''
            : entry.isCw
              ? `DAILY CW ${fmtAxisPrice(entry.row.nq_strike)}`
              : entry.isPw
                ? `DAILY PW ${fmtAxisPrice(entry.row.nq_strike)}`
                : '';
          drawWallRay(
            entry.row.nq_strike,
            label,
            lineCol,
            textCol,
            [],
            entry.isCw || entry.isPw ? 1.65 : isMajor ? 1.1 : 0.75,
            entry.isCw || entry.isPw ? (renderZones ? 0.78 : 0.9) : isMajor ? (renderZones ? 0.38 : 0.48) : renderZones ? 0.18 : 0.24,
          );
        }
        if (gexLevelFilter.showFlip && (hasButterflySync ? liveGexContext.allStaticWalls.flip : liveGexContext.staticWalls.flip)) {
          const dFlip = hasButterflySync ? liveGexContext.allStaticWalls.flip : liveGexContext.staticWalls.flip;
          drawWallRay(
            dFlip,
            hasDailyWing ? '' : `DAILY FLIP ${fmtAxisPrice(dFlip!)}`,
            gexNetFlipLineCol,
            gexNetFlipTextCol,
            [6, 4],
            1.4,
            0.78,
          );
        }
      }

      if (renderLines && effectiveGex15m) {
        const orderedGex15m = [...sideProfiles.allGex15mRows]
          .filter((entry) => allowRankedLevel(entry, 'gex'))
          .sort((a, b) => a.rank - b.rank);
        for (const entry of orderedGex15m) {
          const val = entry.row.gex;
          const isPos = val >= 0;
          const isMajor = entry.isCw || entry.isPw || entry.rank <= 6;
          const lineCol = entry.isCw ? gexCallLineCol : entry.isPw ? gexPutLineCol : isPos ? gexPutLineCol : gexCallLineCol;
          const textCol = entry.isCw ? gexCallTextCol : entry.isPw ? gexPutTextCol : isPos ? gexPutTextCol : gexCallTextCol;
          const label = has15mWing
            ? ''
            : entry.isCw
              ? `15M CW ${fmtAxisPrice(entry.row.nq_strike)}`
              : entry.isPw
                ? `15M PW ${fmtAxisPrice(entry.row.nq_strike)}`
                : '';
          drawWallRay(
            entry.row.nq_strike,
            label,
            lineCol,
            textCol,
            [],
            entry.isCw || entry.isPw ? 1.65 : isMajor ? 1.1 : 0.75,
            entry.isCw || entry.isPw ? (renderZones ? 0.8 : 0.92) : isMajor ? (renderZones ? 0.38 : 0.5) : renderZones ? 0.2 : 0.26,
          );
        }
        if (gexLevelFilter.showFlip && (hasButterflySync ? liveGexContext.allDelayedWalls.flip : liveGexContext.delayedWalls.flip)) {
          const mFlip = hasButterflySync ? liveGexContext.allDelayedWalls.flip : liveGexContext.delayedWalls.flip;
          drawWallRay(
            mFlip,
            has15mWing ? '' : `15M FLIP ${fmtAxisPrice(mFlip!)}`,
            gexNetFlipLineCol,
            gexNetFlipTextCol,
            [6, 4],
            1.4,
            0.78,
          );
        }
      }

      if (renderLines && effectiveDexDaily) {
        const orderedDexDaily = [...sideProfiles.allDexDailyRows]
          .filter((entry) => allowRankedLevel(entry, 'dex'))
          .sort((a, b) => a.rank - b.rank);
        for (const entry of orderedDexDaily) {
          const val = entry.row.dex;
          const isPos = val >= 0;
          const isMajor = entry.rank <= 6;
          drawWallRay(
            entry.row.nq_strike,
            '',
            isPos ? gexPutLineCol : gexCallLineCol,
            isPos ? gexPutTextCol : gexCallTextCol,
            [],
            entry.rank <= 2 ? 1.25 : isMajor ? 1.0 : 0.7,
            entry.rank <= 2 ? (renderZones ? 0.55 : 0.65) : isMajor ? (renderZones ? 0.3 : 0.38) : renderZones ? 0.16 : 0.22,
          );
        }
      }

      if (renderLines && effectiveDex15m) {
        const orderedDex15m = [...sideProfiles.allDex15mRows]
          .filter((entry) => allowRankedLevel(entry, 'dex'))
          .sort((a, b) => a.rank - b.rank);
        for (const entry of orderedDex15m) {
          const val = entry.row.dex;
          const isPos = val >= 0;
          const isMajor = entry.rank <= 6;
          drawWallRay(
            entry.row.nq_strike,
            '',
            isPos ? gexPutLineCol : gexCallLineCol,
            isPos ? gexPutTextCol : gexCallTextCol,
            [4, 4],
            entry.rank <= 2 ? 1.25 : isMajor ? 1.0 : 0.7,
            entry.rank <= 2 ? (renderZones ? 0.55 : 0.65) : isMajor ? (renderZones ? 0.3 : 0.38) : renderZones ? 0.16 : 0.22,
          );
        }
      }

      if (renderLines) flushWallRays();

      // #37 Intraday 15m Wall Migration Trail (CW / PW / Gamma Flip trajectory over time, removable & customizable in GEX settings)
      if (gexTrailCfg.show15mTrail && effectiveGex15m && intradayGexMigration && intradayGexMigration.length >= 2 && vis.length > 0) {
        const minVisT = vis[0].t - barStepMs;
        const maxVisT = (vis[vis.length - 1].T || vis[vis.length - 1].t) + barStepMs;
        const trailPts = intradayGexMigration.filter((pt) => pt.t >= minVisT && pt.t <= maxVisT);
        if (trailPts.length >= 2) {
          const drawTrail = (getter: (pt: (typeof trailPts)[number]) => number | null, color: string) => {
            ctx.save();
            ctx.strokeStyle = color;
            ctx.lineWidth = gexTrailCfg.lineWidth;
            if (gexTrailCfg.lineStyle === 'dashed') ctx.setLineDash([5, 4]);
            ctx.globalAlpha = 0.82;
            ctx.beginPath();
            let started = false;
            for (const pt of trailPts) {
              const val = getter(pt);
              if (val === null || !Number.isFinite(val)) continue;
              const tx = tsToX(pt.t);
              const ty = priceToY(val);
              if (!started) { ctx.moveTo(tx, ty); started = true; }
              else ctx.lineTo(tx, ty);
            }
            if (started) ctx.stroke();
            ctx.restore();
          };
          drawTrail((p) => p.call_wall, gexTrailCfg.cwColor);
          drawTrail((p) => p.put_wall, gexTrailCfg.pwColor);
          drawTrail((p) => p.gamma_flip, gexTrailCfg.flipColor);
        }
      }

      // #40 Pinned Gamma Strikes from Greeks Workspace
      if (pinnedGammaStrikes.length > 0) {
        for (const strike of pinnedGammaStrikes) {
          if (strike < chartStats.minP || strike > chartStats.maxP) continue;
          const py = Math.round(priceToY(strike)) + 0.5;
          if (py < padTop + 6 || py > padTop + plotH - 6) continue;
          ctx.save();
          ctx.setLineDash([6, 3]);
          ctx.strokeStyle = '#fbbf24';
          ctx.lineWidth = 1.35;
          ctx.globalAlpha = 0.9;
          ctx.beginPath();
          ctx.moveTo(candleLeft, py);
          ctx.lineTo(rayRightX, py);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.font = 'bold 9.5px ui-monospace, SFMono-Regular, monospace';
          ctx.fillStyle = '#fde68a';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'bottom';
          ctx.fillText(`PINNED ${fmtAxisPrice(strike)}`, candleLeft + 10, py - 2);
          ctx.restore();
        }
      }
    }

    // 3. Progressive LOD Candles: Clean Footprint (colW >= 48) -> Volume Boxes (22 <= colW < 48) -> Normal OHLC Candles (colW < 22 or Footprint Off)
    const nCandles = vis.length;
    const renderFootprintMode = effectiveShowFootprint && colW >= 48;
    const renderVolBoxesMode = effectiveShowFootprint && !renderFootprintMode && colW >= 22;

    const pxPerStep = (chartStats.baseStep / Math.max(chartStats.maxP - chartStats.minP, 1e-6)) * plotH;
    const minRowH = 12;
    const coalesceGroup = pxPerStep < minRowH ? Math.ceil(minRowH / Math.max(pxPerStep, 0.5)) : 1;
    const footprintStep = Math.max(chartStats.baseStep * coalesceGroup, 1e-6);
    const spansMultiDays = nCandles > 1 && vis[nCandles - 1].t - vis[0].t > 12 * 3_600_000;

    const bubblesActive = bubblesCfg.enabled && bubblesCfg.visible;
    const needDisplayRows = renderFootprintMode || renderVolBoxesMode || bubblesActive;
    const batchSolidOhlc = !renderFootprintMode && !renderVolBoxesMode && !bubblesActive;
    const bullWicksBatch: number[] = [];
    const bearWicksBatch: number[] = [];
    const bullBodiesBatch: number[] = [];
    const bearBodiesBatch: number[] = [];

    const coalesceSubPx = batchSolidOhlc && colW < 2;
    const bullColMap = coalesceSubPx ? new Map<number, [number, number, number, number, number, number]>() : null;
    const bearColMap = coalesceSubPx ? new Map<number, [number, number, number, number, number, number]>() : null;

    for (let idx = 0; idx < nCandles; idx++) {
      const cx = candleLeft + (idx + visibleWindow.firstBarSlot) * colW;
      // Strictly cull off-screen candles so panning deep history never renders hidden bars
      if (cx + colW < candleLeft - 2 || cx > candleRight + 2) continue;
      const c = vis[idx];
      const div = getUnitDivisor(c);
      const isBull = c.c >= c.o;
      const candleColor = isBull ? cw.bullFill : cw.bearFill;
      const candleStroke = isLight
        ? isBull
          ? cw.bullBorderLight
          : cw.bearBorderLight
        : isBull
          ? cw.bullBorderDark
          : cw.bearBorderDark;
      const yHigh = priceToY(c.h);
      const yLow = priceToY(c.l);
      const yOpen = priceToY(c.o);
      const yClose = priceToY(c.c);

      // Subtle Vertical Column Divider only in mid-zoom Volume Box mode
      if (renderVolBoxesMode) {
        ctx.strokeStyle = gridColLine;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(Math.round(cx) + 0.5, padTop);
        ctx.lineTo(Math.round(cx) + 0.5, padTop + plotH);
        ctx.stroke();
      }

      const levels = c.levels;
      let displayRows: DisplayClusterRow[] = [];
      let barFootprintStep = footprintStep;
      let localMaxTotal = 1e-6;
      let avgCandleCellVol = 1e-6;
      const candleIsExact = Boolean(c.isExactFootprint || c.hasExchangeDelta);
      const candleHasProfile = Boolean(c.hasSubBarProfile && levels.length > 0);
      const candleAllowFootprint = !exactTicksOnly || candleIsExact || candleHasProfile;
      const isPureExactCandle = Boolean(c.isExactFootprint && !c.hasSubBarProfile && levels.length >= 4);

      if (needDisplayRows && candleAllowFootprint && levels.length > 0) {
        const subMinFlag = barStepMs < 60_000 ? 1 : 0;
        const rowCacheKey = `${barFootprintStep}|${chartStats.baseStep}|${div}|${renderFootprintMode ? 1 : 0}|${minCellVol}|${isExternalBacktestChart ? 1 : 0}|${subMinFlag}|${c.v}|${c.c}|${c.pocPrice}|${levels.length}`;
        let candleCache = CANDLE_ROWS_CACHE.get(c);
        const cachedEntry = candleCache?.get(rowCacheKey);

        if (cachedEntry) {
          barFootprintStep = cachedEntry.barFootprintStep;
          displayRows = cachedEntry.displayRows;
          localMaxTotal = cachedEntry.localMaxTotal;
          avgCandleCellVol = cachedEntry.avgCandleCellVol;
        } else {
          if (renderFootprintMode) {
            const buildBucketMap = (stepVal: number) => {
              const bMap = new Map<
                number,
                {
                  bucketIdx: number;
                  bidVol: number;
                  askVol: number;
                  isPoc: boolean;
                  imbalance: OrderflowCandleLevel['imbalance'];
                  absorption: OrderflowCandleLevel['absorption'];
                  absorptionVol: number;
                }
              >();
              for (const lv of levels) {
                const bIdx = Math.floor((lv.price + stepVal * 0.0001) / stepVal);
                let b = bMap.get(bIdx);
                if (!b) {
                  b = {
                    bucketIdx: bIdx,
                    bidVol: 0,
                    askVol: 0,
                    isPoc: false,
                    imbalance: null,
                    absorption: null,
                    absorptionVol: 0,
                  };
                  bMap.set(bIdx, b);
                }
                b.bidVol += lv.bidVol / div;
                b.askVol += lv.askVol / div;
                if (Math.abs(lv.price - c.pocPrice) <= stepVal * 0.52) b.isPoc = true;
                if (lv.imbalance && c.isExactFootprint && !c.hasSubBarProfile) b.imbalance = lv.imbalance;
                if (lv.absorption) {
                  const abScaled = (lv.absorptionVol ?? lv.totalVol) / div;
                  if (!b.absorption || abScaled >= b.absorptionVol) {
                    b.absorption = lv.absorption;
                    b.absorptionVol = abScaled;
                  }
                }
              }
              return bMap;
            };

            let bucketMap = buildBucketMap(barFootprintStep);
            // Prevent single-block collapses on fast sub-minute bars only (keeps 1m+ grid heights uniform)
            if (barStepMs < 60_000 && bucketMap.size < 2 && levels.length >= 2) {
              const lvlMin = Math.min(...levels.map((l) => l.price));
              const lvlMax = Math.max(...levels.map((l) => l.price));
              const lvlSpan = Math.max(lvlMax - lvlMin, chartStats.baseStep * 0.5, 1e-6);
              const targetParts = Math.min(Math.max(levels.length, 3), 5);
              const refinedStep = Math.max(lvlSpan / targetParts, 1e-6);
              const refinedMap = buildBucketMap(refinedStep);
              if (refinedMap.size >= 2) {
                barFootprintStep = refinedStep;
                bucketMap = refinedMap;
              }
            }

            const sortedBuckets = Array.from(bucketMap.values()).sort((a, b) => b.bucketIdx - a.bucketIdx);
            if (sortedBuckets.length > 0) {
              // Keep live footprint bars authentic; fill interior holes only on sparse external backtest candles
              const isSparseBacktest = isExternalBacktestChart && (!c.isExactFootprint || sortedBuckets.length < 3);
              const maxBIdx = isSparseBacktest
                ? Math.max(sortedBuckets[0].bucketIdx, Math.floor((c.h + barFootprintStep * 0.0001) / barFootprintStep))
                : sortedBuckets[0].bucketIdx;
              const minBIdx = isSparseBacktest
                ? Math.min(sortedBuckets[sortedBuckets.length - 1].bucketIdx, Math.floor((c.l + barFootprintStep * 0.0001) / barFootprintStep))
                : sortedBuckets[sortedBuckets.length - 1].bucketIdx;

              const filledMap = new Map<number, { bidVol: number; askVol: number }>();
              if (isSparseBacktest && maxBIdx > minBIdx) {
                const bullSplit = c.c >= c.o ? 0.42 : 0.58;
                const askSplit = 1 - bullSplit;
                for (let bIdx = maxBIdx; bIdx >= minBIdx; bIdx--) {
                  const ex = bucketMap.get(bIdx);
                  if (ex && ex.bidVol + ex.askVol > 0) {
                    filledMap.set(bIdx, { bidVol: ex.bidVol, askVol: ex.askVol });
                    continue;
                  }
                  let prevPop: { bidVol: number; askVol: number; dist: number } | null = null;
                  let nextPop: { bidVol: number; askVol: number; dist: number } | null = null;
                  for (let s = 1; s <= 12; s++) {
                    if (!prevPop) {
                      const up = bucketMap.get(bIdx + s);
                      if (up && up.bidVol + up.askVol > 0) prevPop = { bidVol: up.bidVol, askVol: up.askVol, dist: s };
                    }
                    if (!nextPop) {
                      const dn = bucketMap.get(bIdx - s);
                      if (dn && dn.bidVol + dn.askVol > 0) nextPop = { bidVol: dn.bidVol, askVol: dn.askVol, dist: s };
                    }
                    if (prevPop && nextPop) break;
                  }
                  if (prevPop && nextPop) {
                    const w1 = 1 / prevPop.dist;
                    const w2 = 1 / nextPop.dist;
                    filledMap.set(bIdx, {
                      bidVol: Math.max(0.2, ((prevPop.bidVol * w1 + nextPop.bidVol * w2) / (w1 + w2)) * 0.65),
                      askVol: Math.max(0.2, ((prevPop.askVol * w1 + nextPop.askVol * w2) / (w1 + w2)) * 0.65),
                    });
                  } else if (prevPop || nextPop) {
                    const src = (prevPop || nextPop)!;
                    filledMap.set(bIdx, {
                      bidVol: Math.max(0.2, src.bidVol * 0.45),
                      askVol: Math.max(0.2, src.askVol * 0.45),
                    });
                  } else {
                    const fallbackTot = Math.max(1, c.v / div / Math.max(maxBIdx - minBIdx + 1, 2));
                    filledMap.set(bIdx, {
                      bidVol: fallbackTot * bullSplit,
                      askVol: fallbackTot * askSplit,
                    });
                  }
                }
              }

              for (let bIdx = maxBIdx; bIdx >= minBIdx; bIdx--) {
                const existing = bucketMap.get(bIdx);
                const filled = filledMap.get(bIdx);
                const bidVol = existing && existing.bidVol + existing.askVol > 0 ? existing.bidVol : filled?.bidVol ?? 0;
                const askVol = existing && existing.bidVol + existing.askVol > 0 ? existing.askVol : filled?.askVol ?? 0;
                displayRows.push({
                  price: (bIdx + 0.5) * barFootprintStep,
                  bidVol,
                  askVol,
                  totalVol: bidVol + askVol,
                  delta: askVol - bidVol,
                  isPoc: existing ? existing.isPoc : false,
                  imbalance: existing ? existing.imbalance : null,
                  absorption: existing ? existing.absorption : null,
                  absorptionVol: existing ? existing.absorptionVol : 0,
                });
              }
              if (displayRows.length > 0 && !displayRows.some((r) => r.isPoc)) {
                let bestRi = 0;
                for (let ri = 1; ri < displayRows.length; ri++) {
                  if (displayRows[ri].totalVol > displayRows[bestRi].totalVol) bestRi = ri;
                }
                displayRows[bestRi].isPoc = true;
              }
            }
          } else {
            const effGroup = Math.max(1, Math.ceil(levels.length / 28));
            for (let i = 0; i < levels.length; i += effGroup) {
              const chunk = levels.slice(i, i + effGroup);
              let bidVol = 0;
              let askVol = 0;
              let weightedPrice = 0;
              let totalW = 0;
              let isPoc = false;
              let imbalance: OrderflowCandleLevel['imbalance'] = null;
              let absorption: OrderflowCandleLevel['absorption'] = null;
              let absorptionVol = 0;
              for (const lv of chunk) {
                const bScaled = lv.bidVol / div;
                const aScaled = lv.askVol / div;
                bidVol += bScaled;
                askVol += aScaled;
                const w = Math.max(bScaled + aScaled, 1e-6);
                weightedPrice += lv.price * w;
                totalW += w;
                if (Math.abs(lv.price - c.pocPrice) < 1e-6) isPoc = true;
                if (lv.imbalance && c.isExactFootprint && !c.hasSubBarProfile) imbalance = lv.imbalance;
                if (lv.absorption) {
                  const abScaled = (lv.absorptionVol ?? lv.totalVol) / div;
                  if (!absorption || abScaled >= absorptionVol) {
                    absorption = lv.absorption;
                    absorptionVol = abScaled;
                  }
                }
              }
              const avgP = totalW > 0 ? weightedPrice / totalW : chunk[Math.floor(chunk.length / 2)].price;
              displayRows.push({
                price: avgP,
                bidVol,
                askVol,
                totalVol: bidVol + askVol,
                delta: askVol - bidVol,
                isPoc,
                imbalance,
                absorption,
                absorptionVol,
              });
            }
          }

          let totalCandleCellVol = 0;
          for (const r of displayRows) {
            localMaxTotal = Math.max(localMaxTotal, r.totalVol);
            totalCandleCellVol += r.totalVol;
          }
          avgCandleCellVol = displayRows.length > 0 ? totalCandleCellVol / displayRows.length : localMaxTotal;

          const candleHasBidAsk = Boolean(displayRows.some((r) => r.bidVol > 0 || r.askVol > 0));
          if (candleHasBidAsk && displayRows.length >= 2 && isPureExactCandle) {
            const sortedAsc = [...displayRows].sort((a, b) => a.price - b.price);
            if (sortedAsc.length >= 4) {
              const minImbVol = Math.max(avgCandleCellVol * 1.2, localMaxTotal * 0.22, minCellVol, 0.01);
              const dustFloor = Math.max(avgCandleCellVol * 0.08, 1e-6);
              for (let rIdx = 0; rIdx < sortedAsc.length; rIdx++) {
                const cur = sortedAsc[rIdx];
                let computedImb: OrderflowCandleLevel['imbalance'] = null;
                if (rIdx > 0) {
                  const diagBid = sortedAsc[rIdx - 1].bidVol;
                  const passBuy =
                    cur.askVol >= minImbVol &&
                    (diagBid >= dustFloor
                      ? cur.askVol >= diagBid * 3.4
                      : cur.askVol >= Math.max(avgCandleCellVol * 2.4, localMaxTotal * 0.45));
                  if (passBuy) computedImb = 'BUY_IMB';
                }
                if (!computedImb && rIdx < sortedAsc.length - 1) {
                  const diagAsk = sortedAsc[rIdx + 1].askVol;
                  const passSell =
                    cur.bidVol >= minImbVol &&
                    (diagAsk >= dustFloor
                      ? cur.bidVol >= diagAsk * 3.4
                      : cur.bidVol >= Math.max(avgCandleCellVol * 2.4, localMaxTotal * 0.45));
                  if (passSell) computedImb = 'SELL_IMB';
                }
                cur.imbalance = computedImb;
              }
            }
          }

          if (!candleCache) {
            candleCache = new Map();
            CANDLE_ROWS_CACHE.set(c, candleCache);
          } else if (candleCache.size > 4) {
            candleCache.clear();
          }
          candleCache.set(rowCacheKey, {
            barFootprintStep,
            displayRows,
            localMaxTotal,
            avgCandleCellVol,
            isPureExactCandle,
          });
        }
      }

      if (renderFootprintMode && displayRows.length > 0) {
        // ZOOMED IN: Refined Unified-Grid Gapless Trader Dale Footprint + Clean Breathing Column Margin
        const colGap = colW >= 82 ? 5 : colW >= 62 ? 4 : 3;
        const colX0 = Math.round(cx) + 1;
        const colX1 = Math.round(cx + colW) - colGap;
        const spineW = Math.min(Math.max(Math.round(colW * 0.072), 4), 6);
        const cellX = colX0 + spineW;
        const cellW = Math.max(colX1 - cellX, 20);

        let minTopY = Number.POSITIVE_INFINITY;
        let maxBotY = yLow;
        let pocCellBounds: { y0: number; h: number } | null = null;
        const rowDividerColor = isLight ? 'rgba(15, 23, 42, 0.065)' : 'rgba(255, 255, 255, 0.055)';

        for (let ri = 0; ri < displayRows.length; ri++) {
          const lv = displayRows[ri];
          const topY = Math.round(priceToY(lv.price + barFootprintStep * 0.5));
          const botY = Math.round(priceToY(lv.price - barFootprintStep * 0.5));
          const rowH = Math.max(botY - topY, 1);
          minTopY = Math.min(minTopY, topY);
          maxBotY = Math.max(maxBotY, topY + rowH);

          // Skip zero-volume gap ticks cleanly so we don't crowd the candle with "0 × 0" noise
          if (lv.totalVol <= 0.0001) {
            ctx.fillStyle = isLight ? 'rgba(148, 163, 184, 0.06)' : 'rgba(30, 41, 59, 0.14)';
            ctx.fillRect(cellX, topY, cellW, rowH);
            if (ri > 0 && rowH >= 6) {
              ctx.fillStyle = rowDividerColor;
              ctx.fillRect(cellX, topY, cellW, 1);
            }
            continue;
          }

          const ratio = Math.min(lv.totalVol / Math.max(localMaxTotal, 1e-6), 1);
          const isAskDom = lv.askVol >= lv.bidVol;
          const meetsMinVol = minCellVol <= 0 || lv.totalVol >= minCellVol;

          if (!meetsMinVol) {
            ctx.fillStyle = isLight ? 'rgba(148, 163, 184, 0.10)' : 'rgba(30, 41, 59, 0.22)';
            ctx.fillRect(cellX, topY, cellW, rowH);
            if (lv.isPoc) pocCellBounds = { y0: topY, h: rowH };
            continue;
          }

          // Refined 3-tier Heatmap Shading (#7 Footprint Mode + #8 Custom Cell Opacity)
          const tier = ratio >= 0.68 ? 2 : ratio >= 0.3 ? 1 : 0;
          const heatPalette = isLight
            ? isAskDom
              ? cw.bullHeatLight
              : cw.bearHeatLight
            : isAskDom
              ? cw.bullHeatDark
              : cw.bearHeatDark;
          ctx.globalAlpha = styleCfg.candleOpacity;
          if (styleCfg.footprintMode === 'delta') {
            const dAbs = Math.min(1, Math.abs(lv.delta) / Math.max(localMaxTotal * 0.65, 1));
            ctx.fillStyle = lv.delta >= 0
              ? `rgba(16, 185, 129, ${(0.14 + dAbs * 0.42).toFixed(3)})`
              : `rgba(244, 63, 94, ${(0.14 + dAbs * 0.42).toFixed(3)})`;
          } else {
            ctx.fillStyle = heatPalette[tier];
          }
          ctx.fillRect(cellX, topY, cellW, rowH);

          // #7 Bid x Ask Embedded Histogram inside cells
          if (styleCfg.footprintMode === 'bid_ask_hist') {
            const midCellX = cellX + cellW * 0.5;
            const halfW = cellW * 0.48;
            const bRatio = Math.min(1, lv.bidVol / Math.max(localMaxTotal * 0.75, 1e-6));
            const aRatio = Math.min(1, lv.askVol / Math.max(localMaxTotal * 0.75, 1e-6));
            ctx.fillStyle = isLight ? 'rgba(225, 29, 72, 0.30)' : 'rgba(244, 63, 94, 0.34)';
            ctx.fillRect(midCellX - bRatio * halfW, topY + 1, bRatio * halfW, Math.max(1, rowH - 2));
            ctx.fillStyle = isLight ? 'rgba(5, 150, 105, 0.30)' : 'rgba(16, 185, 129, 0.34)';
            ctx.fillRect(midCellX, topY + 1, aRatio * halfW, Math.max(1, rowH - 2));
          }
          ctx.globalAlpha = 1;

          // Crisp subtle row hairline inside cluster
          if (ri > 0 && rowH >= 6) {
            ctx.fillStyle = rowDividerColor;
            ctx.fillRect(cellX, topY, cellW, 1);
          }

          if (lv.isPoc) {
            pocCellBounds = { y0: topY, h: rowH };
          }

          if (rowH < 10) continue;

          const cellTextColor = isLight ? '#0f172a' : '#f1f5f9';
          const sepColor = isLight ? 'rgba(71, 85, 105, 0.72)' : 'rgba(148, 163, 184, 0.72)';

          const fontSize = Math.min(colW >= 82 ? 10.5 : colW >= 60 ? 9.5 : 8.5, Math.max(7.5, rowH - 4));
          const midX = cellX + cellW * 0.5;
          const textY = topY + rowH * 0.5 + 0.5;
          ctx.globalAlpha = styleCfg.cellTextOpacity;
          ctx.textBaseline = 'middle';

          if (styleCfg.footprintMode === 'volume' || cellW < 26) {
            ctx.font = `${lv.isPoc ? 'bold' : '600'} ${fontSize}px ui-monospace, SFMono-Regular, monospace`;
            ctx.textAlign = 'center';
            ctx.fillStyle = cellTextColor;
            ctx.fillText(fmtCellQty(lv.totalVol), midX, textY);
          } else if (styleCfg.footprintMode === 'delta') {
            ctx.font = `700 ${fontSize}px ui-monospace, SFMono-Regular, monospace`;
            ctx.textAlign = 'center';
            ctx.fillStyle = lv.delta >= 0 ? (isLight ? '#047857' : '#6ee7b7') : (isLight ? '#be123c' : '#fda4af');
            ctx.fillText(fmtSummarySigned(lv.delta, true), midX, textY);
          } else {
            // Strictly Bid × Ask (Bid left, Ask right)
            const gap = colW >= 64 ? 4.5 : 3.2;
            ctx.font = `500 ${fontSize}px ui-monospace, SFMono-Regular, monospace`;
            ctx.textAlign = 'center';
            ctx.fillStyle = sepColor;
            ctx.fillText('×', midX, textY);

            const sellImb = lv.imbalance === 'SELL_IMB';
            ctx.font = `${sellImb || !isAskDom ? '700' : '500'} ${fontSize}px ui-monospace, SFMono-Regular, monospace`;
            ctx.textAlign = 'right';
            ctx.fillStyle = sellImb ? imbBlue : cellTextColor;
            ctx.fillText(fmtCellQty(lv.bidVol), midX - gap, textY);

            const buyImb = lv.imbalance === 'BUY_IMB';
            ctx.font = `${buyImb || isAskDom ? '700' : '500'} ${fontSize}px ui-monospace, SFMono-Regular, monospace`;
            ctx.textAlign = 'left';
            ctx.fillStyle = buyImb ? imbBlue : cellTextColor;
            ctx.fillText(fmtCellQty(lv.askVol), midX + gap, textY);
          }
          ctx.globalAlpha = 1;

          // Strict inside-candle extreme Unfinished Auction & Exhaustion markers (NO rays extending outside candle)
          if (isPureExactCandle && displayRows.length >= 3 && (ri === 0 || ri === displayRows.length - 1)) {
            const isTop = ri === 0;
            const adj = isTop ? displayRows[1] : displayRows[displayRows.length - 2];
            const minSide = Math.min(lv.bidVol, lv.askVol);
            const isUnfinishedAuction = minSide >= Math.max(avgCandleCellVol * 0.16, 1) && lv.bidVol > 0 && lv.askVol > 0;
            const isExhaustionPrint = adj && adj.totalVol >= avgCandleCellVol * 0.85 && lv.totalVol <= adj.totalVol * 0.34;
            if (isUnfinishedAuction) {
              ctx.fillStyle = '#f59e0b';
              ctx.fillRect(cellX + 1, isTop ? topY + 1 : topY + rowH - 3, Math.max(cellW - 2, 4), 2);
            } else if (isExhaustionPrint) {
              ctx.fillStyle = '#38bdf8';
              ctx.fillRect(cellX + 1, isTop ? topY + 1 : topY + rowH - 3, Math.max(cellW - 2, 4), 2);
            }
          }
        }

        // Subtle outer border around cluster matrix for crisp column separation
        if (Number.isFinite(minTopY) && maxBotY > minTopY) {
          ctx.strokeStyle = isLight ? 'rgba(15, 23, 42, 0.10)' : 'rgba(255, 255, 255, 0.08)';
          ctx.lineWidth = 1;
          ctx.strokeRect(cellX + 0.5, minTopY + 0.5, Math.max(cellW - 1, 1), Math.max(maxBotY - minTopY - 1, 1));
        }

        // Crisp POC outline drawn cleanly on top so adjacent rows never clip it
        if (pocCellBounds && pocCellBounds.h >= 4) {
          ctx.save();
          ctx.strokeStyle = isLight ? '#0f172a' : '#f8fafc';
          ctx.lineWidth = 1.6;
          ctx.strokeRect(
            cellX + 0.8,
            pocCellBounds.y0 + 0.8,
            Math.max(cellW - 1.6, 2),
            Math.max(pocCellBounds.h - 1.6, 2),
          );
          ctx.restore();
        }

        // Clean Left-Edge Candle Spine & High-Low Wick (#8 Custom Opacities)
        const bodyTop = Math.min(yOpen, yClose);
        const bodyH = Math.max(Math.abs(yClose - yOpen), 3);
        const spineCx = colX0 + spineW * 0.5;
        const wickW = colW >= 62 ? 2.2 : 1.8;
        ctx.save();
        ctx.globalAlpha = styleCfg.wickOpacity;
        ctx.strokeStyle = isLight ? candleStroke : candleColor;
        ctx.lineWidth = wickW;
        ctx.beginPath();
        ctx.moveTo(spineCx, yHigh);
        ctx.lineTo(spineCx, yLow);
        ctx.stroke();

        ctx.globalAlpha = styleCfg.candleOpacity;
        ctx.fillStyle = candleColor;
        ctx.fillRect(colX0, bodyTop, spineW, bodyH);
        ctx.strokeStyle = candleStroke;
        ctx.lineWidth = 0.9;
        ctx.strokeRect(colX0 + 0.5, bodyTop + 0.5, Math.max(spineW - 1, 1), Math.max(bodyH - 1, 1));
        ctx.restore();

        // Clean Net Delta value directly below candle low
        const cDelta = c.delta / div;
        if (Math.abs(cDelta) > 0 || c.v > 0) {
          const deltaLabelY = Math.min(maxBotY + 12, padTop + plotH - 8);
          ctx.save();
          ctx.globalAlpha = styleCfg.cellTextOpacity;
          ctx.fillStyle = cDelta >= 0 ? (isLight ? '#15803d' : '#4ade80') : isLight ? '#dc2626' : '#f87171';
          ctx.font = `600 ${colW >= 68 ? 10 : 9}px ui-monospace, SFMono-Regular, monospace`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(fmtSummarySigned(cDelta, colW < 54), cellX + cellW * 0.5, deltaLabelY);
          ctx.restore();
        }
      } else if (renderVolBoxesMode && candleAllowFootprint) {
        // MID ZOOM (22 <= colW < 48): Clean Stacked Volume Boxes + Visible Wick
        const boxCenterX = cx + colW * 0.5;
        const boxMaxW = Math.max(colW - 3, 4);
        const spanPx = Math.max(yLow - yHigh, 6);

        ctx.save();
        ctx.globalAlpha = 0.62 * styleCfg.wickOpacity;
        ctx.strokeStyle = candleStroke;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(boxCenterX, yHigh);
        ctx.lineTo(boxCenterX, yLow);
        ctx.stroke();
        ctx.restore();

        let boxRows = displayRows;
        let boxMax = localMaxTotal;
        if (boxRows.length === 0) {
          const synthCount = Math.max(3, Math.min(8, Math.round(spanPx / 6)));
          const bodyLo = Math.min(c.o, c.c);
          const bodyHi = Math.max(c.o, c.c);
          const totalV = Math.max(c.v / div, 1);
          const synth: DisplayClusterRow[] = [];
          let sMax = 1e-6;
          for (let si = 0; si < synthCount; si++) {
            const p = c.l + ((si + 0.5) / synthCount) * Math.max(c.h - c.l, 1e-6);
            const inBody = p >= bodyLo && p <= bodyHi;
            const weight = inBody ? 1.0 : 0.36;
            const v = (totalV / synthCount) * weight;
            const askV = isBull ? v * 0.62 : v * 0.38;
            const bidV = v - askV;
            sMax = Math.max(sMax, v);
            synth.push({
              price: p,
              bidVol: bidV,
              askVol: askV,
              totalVol: v,
              delta: askV - bidV,
              isPoc: false,
              imbalance: null,
              absorption: null,
              absorptionVol: 0,
            });
          }
          if (synth.length > 0) {
            let bestSi = 0;
            for (let si = 1; si < synth.length; si++) {
              if (synth[si].totalVol > synth[bestSi].totalVol) bestSi = si;
            }
            synth[bestSi].isPoc = true;
          }
          boxRows = synth;
          boxMax = sMax;
        } else if (boxRows.length > Math.max(3, Math.floor(spanPx / 5))) {
          const targetBuckets = Math.max(3, Math.floor(spanPx / 5));
          const sortedAsc = [...boxRows].sort((a, b) => a.price - b.price);
          const groupSz = Math.ceil(sortedAsc.length / targetBuckets);
          const coalesced: DisplayClusterRow[] = [];
          let cMax = 1e-6;
          for (let gi = 0; gi < sortedAsc.length; gi += groupSz) {
            const chunk = sortedAsc.slice(gi, gi + groupSz);
            let bSum = 0;
            let aSum = 0;
            let pSum = 0;
            let hasPoc = false;
            let absSide: OrderflowCandleLevel['absorption'] = null;
            let absVol = 0;
            for (const r of chunk) {
              bSum += r.bidVol;
              aSum += r.askVol;
              pSum += r.price;
              if (r.isPoc) hasPoc = true;
              if (r.absorption && (!absSide || r.absorptionVol >= absVol)) {
                absSide = r.absorption;
                absVol = r.absorptionVol;
              }
            }
            const tot = bSum + aSum;
            cMax = Math.max(cMax, tot);
            coalesced.push({
              price: pSum / chunk.length,
              bidVol: bSum,
              askVol: aSum,
              totalVol: tot,
              delta: aSum - bSum,
              isPoc: hasPoc,
              imbalance: null,
              absorption: absSide,
              absorptionVol: absVol,
            });
          }
          boxRows = coalesced;
          boxMax = cMax;
        }

        const sortedBoxRows = [...boxRows].sort((a, b) => b.price - a.price);
        const bLen = sortedBoxRows.length;
        const boxSlotH = spanPx / Math.max(bLen, 1);
        for (let bi = 0; bi < bLen; bi++) {
          const row = sortedBoxRows[bi];
          const ratio = Math.min(row.totalVol / Math.max(boxMax, 1e-6), 1);
          const isAskDom = row.askVol >= row.bidVol;
          const domHex = isAskDom ? cw.bullFill : cw.bearFill;
          const bw = Math.max((0.3 + 0.7 * ratio) * boxMaxW, 3);
          const y0 = Math.round(yHigh + bi * boxSlotH);
          const y1 = Math.round(yHigh + (bi + 1) * boxSlotH);
          const bh = Math.max(y1 - y0, 2);
          ctx.fillStyle = hexToRgba(domHex, 0.34 + ratio * 0.56);
          ctx.fillRect(boxCenterX - bw * 0.5, y0, bw, bh);
          if (row.isPoc) {
            ctx.strokeStyle = isLight ? '#0f172a' : pocBorderCol;
            ctx.lineWidth = 1.25;
            ctx.strokeRect(boxCenterX - bw * 0.5 + 0.5, y0 + 0.5, Math.max(bw - 1, 1), Math.max(bh - 1, 1));
          }
        }

        // Subtle close-tick marker
        ctx.strokeStyle = candleStroke;
        ctx.lineWidth = 1.3;
        ctx.beginPath();
        ctx.moveTo(boxCenterX, yClose);
        ctx.lineTo(Math.min(cx + colW - 2, boxCenterX + boxMaxW * 0.48), yClose);
        ctx.stroke();
      } else {
        // ZOOMED OUT (colW < 22): Pixel-snapped TradingView-identical solid OHLC Candlesticks
        const rawCenterX = cx + colW * 0.5;
        const wickX = Math.round(rawCenterX) + 0.5;
        const maxGap = colW >= 8 ? 2 : colW >= 4 ? 1 : 0;
        const bodyW = Math.max(1, Math.round(Math.min(colW * 0.72, colW - maxGap)));
        const bodyX = Math.round(rawCenterX - bodyW * 0.5);
        const rawTop = Math.min(yOpen, yClose);
        const rawBot = Math.max(yOpen, yClose);
        const bodyTop = Math.round(rawTop);
        const bodyH = Math.max(1, Math.round(rawBot - rawTop));
        const yH = Math.round(yHigh);
        const yL = Math.round(yLow);

        if (batchSolidOhlc) {
          if (coalesceSubPx) {
            const targetMap = isBull ? bullColMap! : bearColMap!;
            const existing = targetMap.get(wickX);
            const bodyBot = bodyTop + bodyH;
            if (existing) {
              if (yH < existing[0]) existing[0] = yH;
              if (yL > existing[1]) existing[1] = yL;
              if (bodyTop < existing[3]) existing[3] = bodyTop;
              if (bodyBot > existing[5]) existing[5] = bodyBot;
            } else {
              targetMap.set(wickX, [yH, yL, bodyX, bodyTop, bodyW, bodyBot]);
            }
          } else if (isBull) {
            bullWicksBatch.push(wickX, yH, yL);
            bullBodiesBatch.push(bodyX, bodyTop, bodyW, bodyH);
          } else {
            bearWicksBatch.push(wickX, yH, yL);
            bearBodiesBatch.push(bodyX, bodyTop, bodyW, bodyH);
          }
        } else {
          ctx.save();
          ctx.globalAlpha = styleCfg.wickOpacity;
          ctx.strokeStyle = candleColor;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(wickX, yH);
          ctx.lineTo(wickX, yL);
          ctx.stroke();

          ctx.globalAlpha = styleCfg.candleOpacity;
          ctx.fillStyle = candleColor;
          ctx.fillRect(bodyX, bodyTop, bodyW, bodyH);
          ctx.restore();
        }
      }

      // 3.5 Optional Customizable Absorption & Exhaustion Bubbles Indicator (off by default)
      if (bubblesCfg.enabled && bubblesCfg.visible && displayRows.length > 0) {
        const colGapAbs = colW >= 82 ? 5 : colW >= 62 ? 4 : 3;
        const boxX0 = renderFootprintMode
          ? Math.round(cx) + 1
          : colW >= 22
            ? Math.round(cx) + 1.5
            : Math.round(cx + colW * 0.5 - Math.max(colW * 0.44, 5));
        const boxX1 = renderFootprintMode
          ? Math.round(cx + colW) - colGapAbs
          : colW >= 22
            ? Math.round(cx + colW) - 1.5
            : Math.round(cx + colW * 0.5 + Math.max(colW * 0.44, 5));
        const boxW = Math.max(boxX1 - boxX0, 8);
        const boxCenterX = boxX0 + boxW * 0.5;

        ctx.save();
        ctx.beginPath();
        ctx.rect(candleLeft, padTop, Math.max(priceAxisX - candleLeft, 1), plotH);
        ctx.clip();
        ctx.globalAlpha = bubblesCfg.opacity;

        if (bubblesCfg.showAbsorption) {
          const effRowStep = renderFootprintMode
            ? barFootprintStep
            : Math.max((c.h - c.l) / Math.max(displayRows.length, 1), chartStats.baseStep);
          const absBoxes = detectCandleAbsorptionBoxes(c, displayRows, div, effRowStep, timeframe, baseDrawSym).filter(
            (ab) => ab.absLots >= Math.max(1, bubblesCfg.minLots),
          );
          for (const ab of absBoxes) {
            const rawR = computeAbsorptionBubbleRadius(ab.normLots, colW) * bubblesCfg.sizeScale;
            const r = Math.min(rawR, Math.max(14, colW * 0.65));
            if (r <= 0) continue;
            const rawTopY = priceToY(ab.highPrice);
            const rawBotY = priceToY(ab.lowPrice);
            const midY = 0.5 * (rawTopY + rawBotY);
            const minBoxH = renderFootprintMode ? Math.max(15, r * 1.15) : Math.max(8, r * 1.05);
            const boxH = Math.max(rawBotY - rawTopY, minBoxH);
            const boxTopY = midY - boxH * 0.5;
            const isBidAbs = ab.side === 'BID_ABSORPTION';
            const baseHex = isBidAbs ? bubblesCfg.bullColor : bubblesCfg.bearColor;

            ctx.fillStyle = hexToRgba(baseHex, 0.16);
            ctx.strokeStyle = hexToRgba(baseHex, 0.85);
            ctx.lineWidth = 1.35;
            ctx.beginPath();
            ctx.roundRect(boxX0 + 0.5, boxTopY + 0.5, Math.max(boxW - 1, 6), Math.max(boxH - 1, 6), 3);
            ctx.fill();
            ctx.stroke();

            ctx.fillStyle = hexToRgba(baseHex, 0.72);
            ctx.beginPath();
            ctx.arc(boxCenterX, midY, r, 0, Math.PI * 2);
            ctx.fill();
            ctx.strokeStyle = baseHex;
            ctx.lineWidth = 1.4;
            ctx.stroke();

            if (r >= 7.5) {
              const lbl = fmtCellQty(Math.round(ab.absLots));
              const fontSize = Math.min(11.5, Math.max(7.5, Math.round(r * 0.68)));
              ctx.font = `700 ${fontSize}px ui-monospace, SFMono-Regular, monospace`;
              ctx.textAlign = 'center';
              ctx.textBaseline = 'middle';
              ctx.strokeStyle = isLight ? 'rgba(15, 23, 42, 0.65)' : 'rgba(8, 11, 17, 0.85)';
              ctx.lineWidth = 2.4;
              ctx.strokeText(lbl, boxCenterX, midY + 0.5);
              ctx.fillStyle = '#ffffff';
              ctx.fillText(lbl, boxCenterX, midY + 0.5);
            }
          }
        }

        if (bubblesCfg.showExhaustion && displayRows.length >= 3) {
          const sortedDesc = [...displayRows].sort((a, b) => b.price - a.price);
          const topRow = sortedDesc[0];
          const topNext = sortedDesc[1];
          const botRow = sortedDesc[sortedDesc.length - 1];
          const botPrev = sortedDesc[sortedDesc.length - 2];
          const ratioReq = Math.max(1.1, bubblesCfg.volRatio);
          if (topRow.askVol > 0 && topRow.askVol * ratioReq <= Math.max(topNext.askVol, avgCandleCellVol * 0.7)) {
            const ey = priceToY(topRow.price);
            const er = Math.min(14, Math.max(5, colW * 0.16) * bubblesCfg.sizeScale);
            ctx.strokeStyle = bubblesCfg.bearColor;
            ctx.fillStyle = hexToRgba(bubblesCfg.bearColor, 0.24);
            ctx.lineWidth = 1.6;
            ctx.beginPath();
            ctx.arc(boxCenterX, ey, er, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
          }
          if (botRow.bidVol > 0 && botRow.bidVol * ratioReq <= Math.max(botPrev.bidVol, avgCandleCellVol * 0.7)) {
            const ey = priceToY(botRow.price);
            const er = Math.min(14, Math.max(5, colW * 0.16) * bubblesCfg.sizeScale);
            ctx.strokeStyle = bubblesCfg.bullColor;
            ctx.fillStyle = hexToRgba(bubblesCfg.bullColor, 0.24);
            ctx.lineWidth = 1.6;
            ctx.beginPath();
            ctx.arc(boxCenterX, ey, er, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
          }
        }
        ctx.restore();
      }
    }

    if (coalesceSubPx) {
      bullColMap!.forEach(([yH, yL, bX, bTop, bW, bBot], wX) => {
        bullWicksBatch.push(wX, yH, yL);
        bullBodiesBatch.push(bX, bTop, bW, Math.max(1, bBot - bTop));
      });
      bearColMap!.forEach(([yH, yL, bX, bTop, bW, bBot], wX) => {
        bearWicksBatch.push(wX, yH, yL);
        bearBodiesBatch.push(bX, bTop, bW, Math.max(1, bBot - bTop));
      });
    }

    if (batchSolidOhlc && (bullBodiesBatch.length > 0 || bearBodiesBatch.length > 0)) {
      ctx.save();
      ctx.lineWidth = 1;
      ctx.globalAlpha = styleCfg.wickOpacity;
      if (bullWicksBatch.length > 0) {
        ctx.strokeStyle = cw.bullFill;
        ctx.beginPath();
        for (let i = 0; i < bullWicksBatch.length; i += 3) {
          ctx.moveTo(bullWicksBatch[i], bullWicksBatch[i + 1]);
          ctx.lineTo(bullWicksBatch[i], bullWicksBatch[i + 2]);
        }
        ctx.stroke();
      }
      if (bearWicksBatch.length > 0) {
        ctx.strokeStyle = cw.bearFill;
        ctx.beginPath();
        for (let i = 0; i < bearWicksBatch.length; i += 3) {
          ctx.moveTo(bearWicksBatch[i], bearWicksBatch[i + 1]);
          ctx.lineTo(bearWicksBatch[i], bearWicksBatch[i + 2]);
        }
        ctx.stroke();
      }
      ctx.globalAlpha = styleCfg.candleOpacity;
      if (bullBodiesBatch.length > 0) {
        ctx.fillStyle = cw.bullFill;
        for (let i = 0; i < bullBodiesBatch.length; i += 4) {
          ctx.fillRect(bullBodiesBatch[i], bullBodiesBatch[i + 1], bullBodiesBatch[i + 2], bullBodiesBatch[i + 3]);
        }
      }
      if (bearBodiesBatch.length > 0) {
        ctx.fillStyle = cw.bearFill;
        for (let i = 0; i < bearBodiesBatch.length; i += 4) {
          ctx.fillRect(bearBodiesBatch[i], bearBodiesBatch[i + 1], bearBodiesBatch[i + 2], bearBodiesBatch[i + 3]);
        }
      }
      ctx.restore();
    }

    // 3.7 #12 Delta Flip / Zero-Cross Signals Indicator
    if (deltaFlipCfg.enabled && deltaFlipCfg.visible && computedDeltaFlips.length > 0 && vis.length > 0) {
      const minVisT = vis[0].t - barStepMs;
      const maxVisT = (vis[vis.length - 1].T || vis[vis.length - 1].t) + barStepMs;
      ctx.save();
      for (const sig of computedDeltaFlips) {
        if (sig.ts < minVisT || sig.ts > maxVisT) continue;
        const sx = tsToX(sig.ts);
        const sy = priceToY(sig.price);
        if (sx < candleLeft || sx > rayRightX) continue;
        const isBull = sig.side === 'BULL_FLIP';
        const col = isBull ? deltaFlipCfg.bullColor : deltaFlipCfg.bearColor;
        ctx.fillStyle = col;
        ctx.beginPath();
        if (isBull) {
          ctx.moveTo(sx, sy + 5);
          ctx.lineTo(sx - 4.5, sy + 13);
          ctx.lineTo(sx + 4.5, sy + 13);
        } else {
          ctx.moveTo(sx, sy - 5);
          ctx.lineTo(sx - 4.5, sy - 13);
          ctx.lineTo(sx + 4.5, sy - 13);
        }
        ctx.closePath();
        ctx.fill();
        if (deltaFlipCfg.showLabels) {
          ctx.font = 'bold 8px ui-monospace, SFMono-Regular, monospace';
          ctx.textAlign = 'center';
          ctx.fillText(isBull ? 'Δ↑' : 'Δ↓', sx, isBull ? sy + 21 : sy - 19);
        }
      }
      ctx.restore();
    }

    // 3.8 VWAP + Stdev Bands (TradingView Anchor & Source + #52 Auto Swing AVWAPs + #53 Band Labels)
    if (vwapCfg.enabled && vwapCfg.visible && computedVwap.points.length > 0 && vis.length > 0) {
      const startPtIdx = visibleWindow.startIdx;
      const vOff = fullIndicators.offset;
      const minAllowedVwapIdx = vwapCfg.showHistoric ? 0 : computedVwap.activeStartIdx;
      const vPts: Array<{ x: number; y: number; reset: boolean; stdev: number; vwap: number }> = [];
      for (let i = 0; i < vis.length; i++) {
        const relIdx = startPtIdx + i - vOff;
        if (relIdx < minAllowedVwapIdx || relIdx < 0 || relIdx >= computedVwap.points.length) continue;
        const pt = computedVwap.points[relIdx];
        if (!pt || !Number.isFinite(pt.vwap)) continue;
        const x = candleLeft + (i + visibleWindow.firstBarSlot + 0.5) * colW;
        vPts.push({ x, y: priceToY(pt.vwap), reset: pt.reset, stdev: pt.stdev, vwap: pt.vwap });
      }

      if (vPts.length > 1) {
        const drawBand = (mult: number, color: string, fillAlpha: number) => {
          if (mult <= 0) return;
          // Break segments on session anchor resets
          const segments: Array<typeof vPts> = [];
          let curSeg: typeof vPts = [];
          for (const p of vPts) {
            if (p.reset && curSeg.length > 0) {
              segments.push(curSeg);
              curSeg = [];
            }
            curSeg.push(p);
          }
          if (curSeg.length > 0) segments.push(curSeg);

          for (const seg of segments) {
            if (seg.length < 2) continue;
            ctx.save();
            if (vwapCfg.fillBands && fillAlpha > 0) {
              ctx.fillStyle = hexToRgba(color, fillAlpha);
              ctx.beginPath();
              seg.forEach((p, idx) => {
                const yu = priceToY(p.vwap + mult * p.stdev);
                if (idx === 0) ctx.moveTo(p.x, yu);
                else ctx.lineTo(p.x, yu);
              });
              for (let k = seg.length - 1; k >= 0; k--) {
                ctx.lineTo(seg[k].x, priceToY(seg[k].vwap - mult * seg[k].stdev));
              }
              ctx.closePath();
              ctx.fill();
            }

            ctx.strokeStyle = hexToRgba(color, 0.72);
            ctx.lineWidth = 1.1;
            ctx.setLineDash([4, 3]);
            ctx.beginPath();
            seg.forEach((p, idx) => {
              const yu = priceToY(p.vwap + mult * p.stdev);
              if (idx === 0) ctx.moveTo(p.x, yu);
              else ctx.lineTo(p.x, yu);
            });
            ctx.stroke();

            ctx.beginPath();
            seg.forEach((p, idx) => {
              const yd = priceToY(p.vwap - mult * p.stdev);
              if (idx === 0) ctx.moveTo(p.x, yd);
              else ctx.lineTo(p.x, yd);
            });
            ctx.stroke();
            ctx.restore();
          }
          if (vwapCfg.showBandLabels) {
            const lastPt = vPts[vPts.length - 1];
            const lx = Math.min(lastPt.x + 5, rayRightX - 38);
            ctx.save();
            ctx.font = 'bold 8.5px ui-monospace, SFMono-Regular, monospace';
            ctx.fillStyle = color;
            ctx.textAlign = 'left';
            ctx.fillText(`+${mult}σ`, lx, priceToY(lastPt.vwap + mult * lastPt.stdev));
            ctx.fillText(`-${mult}σ`, lx, priceToY(lastPt.vwap - mult * lastPt.stdev));
            ctx.restore();
          }
        };

        if (vwapCfg.band3Enabled) drawBand(vwapCfg.band3Mult, vwapCfg.band3Color, 0.03);
        if (vwapCfg.band2Enabled) drawBand(vwapCfg.band2Mult, vwapCfg.band2Color, 0.045);
        if (vwapCfg.band1Enabled) drawBand(vwapCfg.band1Mult, vwapCfg.band1Color, 0.065);

        // Main VWAP curve
        ctx.save();
        ctx.strokeStyle = vwapCfg.lineColor;
        ctx.lineWidth = 1.75;
        ctx.beginPath();
        let started = false;
        for (const p of vPts) {
          if (p.reset || !started) {
            ctx.moveTo(p.x, p.y);
            started = true;
          } else {
            ctx.lineTo(p.x, p.y);
          }
        }
        ctx.stroke();
        if (vwapCfg.showBandLabels) {
          const lastV = vPts[vPts.length - 1];
          ctx.font = 'bold 9px ui-monospace, SFMono-Regular, monospace';
          ctx.fillStyle = vwapCfg.lineColor;
          ctx.textAlign = 'left';
          ctx.fillText('VWAP', Math.min(lastV.x + 5, rayRightX - 36), lastV.y);
        }
        ctx.restore();
      }

      // #52 Auto Swing High / Swing Low Anchored VWAPs
      if (computedAutoAvwaps.length > 0) {
        const minVisT = vis[0].t - barStepMs;
        const maxVisT = (vis[vis.length - 1].T || vis[vis.length - 1].t) + barStepMs;
        for (const av of computedAutoAvwaps) {
          const pts = av.points.filter((pt) => pt.ts >= minVisT && pt.ts <= maxVisT);
          if (pts.length < 2) continue;
          ctx.save();
          ctx.strokeStyle = av.color;
          ctx.lineWidth = 1.45;
          ctx.setLineDash([5, 3]);
          ctx.beginPath();
          pts.forEach((pt, idx) => {
            const px = tsToX(pt.ts);
            const py = priceToY(pt.vwap);
            if (idx === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          });
          ctx.stroke();
          ctx.setLineDash([]);
          const lastA = pts[pts.length - 1];
          ctx.font = 'bold 8.5px ui-monospace, SFMono-Regular, monospace';
          ctx.fillStyle = av.color;
          ctx.textAlign = 'left';
          ctx.fillText(
            av.kind === 'HIGH' ? 'AVWAP·SH' : 'AVWAP·SL',
            Math.min(tsToX(lastA.ts) + 4, rayRightX - 56),
            priceToY(lastA.vwap),
          );
          ctx.restore();
        }
      }
    }

    // 3.9 #5 PineScript Main-Chart Indicator Overlays (EMA, SMA, VWAP, Highest/Lowest)
    if (overlaySeries.length > 0 && vis.length > 0) {
      const minVisT = vis[0].t - barStepMs;
      const maxVisT = (vis[vis.length - 1].T || vis[vis.length - 1].t) + barStepMs;
      for (const ser of overlaySeries) {
        if (ser.pane !== 'overlay' || ser.points.length === 0) continue;
        ctx.save();
        ctx.strokeStyle = ser.color;
        ctx.lineWidth = 1.65;
        if (ser.style === 'dashed') ctx.setLineDash([5, 4]);
        ctx.beginPath();
        let started = false;
        let lastX = 0;
        let lastY = 0;
        for (const pt of ser.points) {
          if (pt.t < minVisT || pt.t > maxVisT || !Number.isFinite(pt.v)) continue;
          const px = tsToX(pt.t);
          const py = priceToY(pt.v);
          if (!started) {
            ctx.moveTo(px, py);
            started = true;
          } else {
            ctx.lineTo(px, py);
          }
          lastX = px;
          lastY = py;
        }
        if (started) {
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.font = 'bold 9px ui-monospace, SFMono-Regular, monospace';
          ctx.fillStyle = ser.color;
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(ser.label, Math.min(lastX + 4, rayRightX - 54), Math.max(padTop + 10, Math.min(padTop + plotH - 10, lastY)));
        }
        ctx.restore();
      }
    }

    // 4. Backtest Trade Entry/Exit Markers (Buy / Sell / Exit triangles)
    if (effectiveTradeMarkers.length > 0 && vis.length > 0) {
      const minVisT = vis[0].t - barStepMs;
      const maxVisT = vis[vis.length - 1].t + barStepMs;
      for (const mk of effectiveTradeMarkers) {
        if (mk.time < minVisT || mk.time > maxVisT) continue;
        const mx = tsToX(mk.time);
        const my = priceToY(mk.price);
        if (mx < padLeft - 8 || mx > priceAxisX + 8) continue;
        ctx.save();
        if (mk.side === 'BUY') {
          ctx.fillStyle = '#16a34a';
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.moveTo(mx, my + 4);
          ctx.lineTo(mx - 6, my + 14);
          ctx.lineTo(mx + 6, my + 14);
          ctx.closePath();
          ctx.fill();
          ctx.stroke();
        } else if (mk.side === 'SELL') {
          ctx.fillStyle = '#dc2626';
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.moveTo(mx, my - 4);
          ctx.lineTo(mx - 6, my - 14);
          ctx.lineTo(mx + 6, my - 14);
          ctx.closePath();
          ctx.fill();
          ctx.stroke();
        } else {
          ctx.fillStyle = '#d97706';
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.moveTo(mx, my - 5);
          ctx.lineTo(mx + 5, my);
          ctx.lineTo(mx, my + 5);
          ctx.lineTo(mx - 5, my);
          ctx.closePath();
          ctx.fill();
          ctx.stroke();
        }
        if (mk.label) {
          ctx.font = 'bold 9px ui-monospace, SFMono-Regular, monospace';
          ctx.textAlign = 'center';
          ctx.fillStyle = isLight ? '#0f172a' : '#f8fafc';
          ctx.fillText(mk.label, mx, mk.side === 'BUY' ? my + 22 : my - 19);
        }
        ctx.restore();
      }
    }

    // 5. User Drawings & Measure Tool Overlay
    const allDrawingsToRender = draftDrawing ? [...drawings, draftDrawing] : drawings;
    for (const drw of allDrawingsToRender) {
      const isSelected = drw.id === selectedDrawingId;
      ctx.save();
      ctx.strokeStyle = isSelected ? (isLight ? '#0f172a' : '#ffffff') : drw.color;
      ctx.lineWidth = isSelected ? Math.max((drw.lineWidth || 1.6) + 0.7, 2.2) : (drw.lineWidth || 1.6);
      if (drw.dashed) ctx.setLineDash([5, 4]);

      const drawSelHandle = (hx: number, hy: number, col: string) => {
        ctx.save();
        ctx.setLineDash([]);
        ctx.fillStyle = '#ffffff';
        ctx.strokeStyle = col;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(hx, hy, 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      };

      if (drw.type === 'hline') {
        const y = priceToY(drw.p1);
        ctx.beginPath();
        ctx.moveTo(padLeft, y);
        ctx.lineTo(rayRightX, y);
        ctx.stroke();
        if (isSelected) {
          drawSelHandle(candleLeft + (rayRightX - candleLeft) * 0.5, y, drw.color);
        }
      } else if ((drw.type === 'long_pos' || drw.type === 'short_pos') && drw.t2 !== undefined && drw.p2 !== undefined && drw.p3 !== undefined) {
        const isLongPos = drw.type === 'long_pos';
        const x1 = tsToX(drw.t1);
        const x2 = Math.max(x1 + 36, tsToX(drw.t2));
        const bw = x2 - x1;
        const yEntry = priceToY(drw.p1);
        const yTp = priceToY(drw.p2);
        const ySl = priceToY(drw.p3);
        const midX = x1 + bw * 0.5;

        const tpTop = Math.min(yEntry, yTp);
        const tpH = Math.max(2, Math.abs(yTp - yEntry));
        const slTop = Math.min(yEntry, ySl);
        const slH = Math.max(2, Math.abs(ySl - yEntry));

        // Green Profit Zone
        ctx.fillStyle = isLight ? 'rgba(16, 185, 129, 0.22)' : 'rgba(16, 185, 129, 0.20)';
        ctx.fillRect(x1, tpTop, bw, tpH);
        ctx.strokeStyle = isSelected ? '#34d399' : '#10b981';
        ctx.lineWidth = isSelected ? 1.6 : 1;
        ctx.strokeRect(x1 + 0.5, tpTop + 0.5, Math.max(1, bw - 1), Math.max(1, tpH - 1));

        // Red Risk Zone
        ctx.fillStyle = isLight ? 'rgba(244, 63, 94, 0.22)' : 'rgba(244, 63, 94, 0.20)';
        ctx.fillRect(x1, slTop, bw, slH);
        ctx.strokeStyle = isSelected ? '#fb7185' : '#f43f5e';
        ctx.lineWidth = isSelected ? 1.6 : 1;
        ctx.strokeRect(x1 + 0.5, slTop + 0.5, Math.max(1, bw - 1), Math.max(1, slH - 1));

        // Crisp Entry Center Divider
        ctx.strokeStyle = isSelected ? '#ffffff' : isLight ? '#0f172a' : '#e2e8f0';
        ctx.lineWidth = isSelected ? 1.8 : 1.3;
        ctx.beginPath();
        ctx.moveTo(x1, Math.round(yEntry) + 0.5);
        ctx.lineTo(x2, Math.round(yEntry) + 0.5);
        ctx.stroke();

        const tpPts = Math.abs(drw.p2 - drw.p1);
        const slPts = Math.abs(drw.p1 - drw.p3);
        const tpPct = drw.p1 > 0 ? (tpPts / drw.p1) * 100 : 0;
        const slPct = drw.p1 > 0 ? (slPts / drw.p1) * 100 : 0;
        const rr = slPts > 1e-6 ? tpPts / slPts : 0;

        ctx.font = 'bold 9.5px ui-monospace, SFMono-Regular, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        if (bw >= 90 && tpH >= 14) {
          ctx.fillStyle = isLight ? '#065f46' : '#6ee7b7';
          ctx.fillText(`Target: +${tpPts.toFixed(2)} (${tpPct.toFixed(2)}%)`, midX, tpTop + Math.min(tpH * 0.5, 11));
        }
        if (bw >= 90 && slH >= 14) {
          ctx.fillStyle = isLight ? '#9f1239' : '#fda4af';
          ctx.fillText(`Stop: -${slPts.toFixed(2)} (${slPct.toFixed(2)}%)`, midX, slTop + Math.max(slH - 10, slH * 0.5));
        }

        // Center R:R Pill Badge
        if (bw >= 64) {
          const rrLabel = `${isLongPos ? 'LONG' : 'SHORT'} · R:R ${rr.toFixed(2)}`;
          const rw = Math.min(bw - 6, ctx.measureText(rrLabel).width + 12);
          ctx.fillStyle = isLight ? 'rgba(15, 23, 42, 0.90)' : 'rgba(15, 23, 42, 0.94)';
          ctx.beginPath();
          ctx.roundRect(midX - rw * 0.5, yEntry - 9, rw, 18, 3);
          ctx.fill();
          ctx.strokeStyle = isLongPos ? '#10b981' : '#f43f5e';
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.fillStyle = '#f8fafc';
          ctx.fillText(rrLabel, midX, yEntry + 0.5);
        }

        // Interactive Drag Handles when selected
        if (isSelected) {
          drawSelHandle(midX, yTp, '#10b981');
          drawSelHandle(midX, ySl, '#f43f5e');
          drawSelHandle(x1, yEntry, '#38bdf8');
          drawSelHandle(x2, yEntry, '#94a3b8');
        }
      } else if (drw.type === 'trendline' && drw.t2 !== undefined && drw.p2 !== undefined) {
        const x1 = tsToX(drw.t1);
        const y1 = priceToY(drw.p1);
        const x2 = tsToX(drw.t2);
        const y2 = priceToY(drw.p2);
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
        if (isSelected) {
          drawSelHandle(x1, y1, drw.color);
          drawSelHandle(x2, y2, drw.color);
        }
      } else if (drw.type === 'rect' && drw.t2 !== undefined && drw.p2 !== undefined) {
        const x1 = tsToX(drw.t1);
        const y1 = priceToY(drw.p1);
        const x2 = tsToX(drw.t2);
        const y2 = priceToY(drw.p2);
        const rx = Math.min(x1, x2);
        const ry = Math.min(y1, y2);
        const rw = Math.max(Math.abs(x2 - x1), 2);
        const rh = Math.max(Math.abs(y2 - y1), 2);
        ctx.fillStyle = `${drw.color}20`;
        ctx.fillRect(rx, ry, rw, rh);
        ctx.strokeRect(rx, ry, rw, rh);
        if (isSelected) {
          drawSelHandle(x1, y1, drw.color);
          drawSelHandle(x2, y2, drw.color);
        }
      } else if ((drw.type === 'measure' || drw.type === 'date_price_range') && drw.t2 !== undefined && drw.p2 !== undefined) {
        const x1 = tsToX(drw.t1);
        const y1 = priceToY(drw.p1);
        const x2 = tsToX(drw.t2);
        const y2 = priceToY(drw.p2);
        const rx = Math.min(x1, x2);
        const ry = Math.min(y1, y2);
        const rw = Math.max(Math.abs(x2 - x1), 2);
        const rh = Math.max(Math.abs(y2 - y1), 2);
        const dp = drw.p2 - drw.p1;
        const pct = drw.p1 > 0 ? (dp / drw.p1) * 100 : 0;
        const isRange = drw.type === 'date_price_range';
        const mColor = isRange ? (drw.color || '#38bdf8') : dp >= 0 ? '#16a34a' : '#dc2626';
        ctx.fillStyle = isRange ? hexToRgba(mColor, 0.14) : dp >= 0 ? 'rgba(22, 163, 74, 0.14)' : 'rgba(220, 38, 38, 0.14)';
        ctx.fillRect(rx, ry, rw, rh);
        ctx.strokeStyle = mColor;
        ctx.setLineDash([4, 3]);
        ctx.strokeRect(rx, ry, rw, rh);
        ctx.setLineDash([]);
        const loT = Math.min(drw.t1, drw.t2);
        const hiT = Math.max(drw.t1, drw.t2);
        const barsApprox = Math.max(1, Math.round(Math.abs(drw.t2 - drw.t1) / Math.max(barStepMs, 1)));
        let label = `${dp >= 0 ? '+' : ''}${dp.toFixed(2)} (${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%) · ${barsApprox}b · ${fmtDuration(drw.t2 - drw.t1)}`;
        if (isRange) {
          let sumVol = 0;
          let sumDelta = 0;
          for (const b of activeCandles) {
            if (b.t >= loT - barStepMs * 0.5 && b.t <= hiT + barStepMs * 0.5) {
              const divB = getUnitDivisor(b);
              sumVol += b.v / divB;
              sumDelta += b.delta / divB;
            }
          }
          const tickEst = Math.round(Math.abs(dp) / Math.max(chartStats.baseStep || 0.25, 0.01));
          label = `${dp >= 0 ? '+' : ''}${dp.toFixed(2)} (${tickEst}t · ${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%) · ${barsApprox}b (${fmtDuration(hiT - loT)}) · Vol ${fmtSummaryUnsigned(sumVol, true)} · Δ ${fmtSummarySigned(sumDelta, true)}`;
        }
        const boxW = Math.max(label.length * 6.0 + 16, 150);
        const lx = Math.min(Math.max(rx + rw * 0.5 - boxW * 0.5, padLeft + 6), priceAxisX - boxW - 6);
        const ly = Math.max(padTop + 6, ry - 22);
        ctx.fillStyle = isLight ? '#0f172a' : 'rgba(10, 14, 22, 0.94)';
        ctx.fillRect(lx, ly, boxW, 18);
        ctx.strokeStyle = mColor;
        ctx.lineWidth = 0.8;
        ctx.strokeRect(lx + 0.5, ly + 0.5, boxW - 1, 17);
        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 9.5px ui-monospace, SFMono-Regular, monospace';
        ctx.textAlign = 'center';
        ctx.fillText(label, lx + boxW * 0.5, ly + 9.5);
        if (isSelected) {
          drawSelHandle(x1, y1, mColor);
          drawSelHandle(x2, y2, mColor);
        }
      } else if (drw.type === 'fib' && drw.t2 !== undefined && drw.p2 !== undefined) {
        const x1 = tsToX(drw.t1);
        const y1 = priceToY(drw.p1);
        const x2 = tsToX(drw.t2);
        const y2 = priceToY(drw.p2);
        const xMin = Math.min(x1, x2);
        const xMax = Math.max(xMin + 96, Math.max(x1, x2));
        const lvlColorMap: Record<number, string> = {
          0: '#94a3b8',
          0.236: '#f43f5e',
          0.382: '#f59e0b',
          0.5: '#22c55e',
          0.618: '#38bdf8',
          0.786: '#a855f7',
          1: '#94a3b8',
          1.272: '#2dd4bf',
          1.618: '#fbbf24',
          2: '#f472b6',
          2.618: '#c084fc',
        };
        const y382 = priceToY(drw.p2 + (drw.p1 - drw.p2) * 0.382);
        const y618 = priceToY(drw.p2 + (drw.p1 - drw.p2) * 0.618);
        ctx.fillStyle = isLight ? 'rgba(245, 158, 11, 0.10)' : 'rgba(250, 204, 21, 0.08)';
        ctx.fillRect(xMin, Math.min(y382, y618), xMax - xMin, Math.abs(y618 - y382));

        ctx.save();
        ctx.setLineDash([4, 3]);
        ctx.strokeStyle = isSelected ? (isLight ? '#0f172a' : '#ffffff') : 'rgba(148, 163, 184, 0.65)';
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
        ctx.restore();

        const ratiosToDraw = drw.showExtensions ? [...FIB_LEVELS, ...FIB_EXTENSION_LEVELS] : FIB_LEVELS;
        for (const ratio of ratiosToDraw) {
          const lvlPrice = drw.p2 + (drw.p1 - drw.p2) * ratio;
          const fy = Math.round(priceToY(lvlPrice)) + 0.5;
          if (fy < padTop || fy > padTop + plotH) continue;
          const lCol = isSelected ? (isLight ? '#0f172a' : '#ffffff') : lvlColorMap[ratio] || drw.color;
          ctx.save();
          ctx.strokeStyle = lCol;
          ctx.lineWidth = ratio === 0.618 || ratio === 0.5 || ratio === 1.618 ? 1.5 : 1.1;
          if (ratio !== 0 && ratio !== 0.5 && ratio !== 0.618 && ratio !== 1) {
            ctx.setLineDash([4, 3]);
          }
          ctx.beginPath();
          ctx.moveTo(xMin, fy);
          ctx.lineTo(xMax, fy);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.font = 'bold 9.5px ui-monospace, SFMono-Regular, monospace';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'bottom';
          ctx.fillStyle = lCol;
          ctx.fillText(`${ratio.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')} (${fmtAxisPrice(lvlPrice)})`, xMin + 4, fy - 2);
          ctx.restore();
        }
        if (isSelected) {
          drawSelHandle(x1, y1, drw.color);
          drawSelHandle(x2, y2, drw.color);
        }
      } else if (drw.type === 'avwap') {
        const anchorTs = drw.t1;
        let cumV = 0;
        let cumPV = 0;
        let cumP2V = 0;
        const pts: Array<{ x: number; y: number; yUp: number; yDn: number; yUp2: number; yDn2: number }> = [];
        for (const bar of activeCandles) {
          if (bar.t < anchorTs) continue;
          const tp = (bar.h + bar.l + bar.c) / 3;
          const vol = Math.max(bar.v, 1);
          cumV += vol;
          cumPV += tp * vol;
          cumP2V += tp * tp * vol;
          const vwapVal = cumPV / cumV;
          const std = Math.sqrt(Math.max(cumP2V / cumV - vwapVal * vwapVal, 0));
          if (bar.t >= vis[0].t - barStepMs && bar.t <= (vis[vis.length - 1]?.T || vis[vis.length - 1]?.t || 0) + barStepMs) {
            pts.push({
              x: tsToX(bar.t),
              y: priceToY(vwapVal),
              yUp: priceToY(vwapVal + std),
              yDn: priceToY(vwapVal - std),
              yUp2: priceToY(vwapVal + 2 * std),
              yDn2: priceToY(vwapVal - 2 * std),
            });
          }
        }
        if (pts.length > 0) {
          ctx.save();
          // ±1σ translucent channel fill
          ctx.fillStyle = hexToRgba(drw.color, 0.08);
          ctx.beginPath();
          pts.forEach((pt, idx) => (idx === 0 ? ctx.moveTo(pt.x, pt.yUp) : ctx.lineTo(pt.x, pt.yUp)));
          for (let k = pts.length - 1; k >= 0; k--) ctx.lineTo(pts[k].x, pts[k].yDn);
          ctx.closePath();
          ctx.fill();

          ctx.strokeStyle = drw.color;
          ctx.lineWidth = isSelected ? 2.4 : 1.85;
          ctx.beginPath();
          pts.forEach((pt, idx) => (idx === 0 ? ctx.moveTo(pt.x, pt.y) : ctx.lineTo(pt.x, pt.y)));
          ctx.stroke();

          ctx.setLineDash([3, 3]);
          ctx.globalAlpha = 0.48;
          ctx.lineWidth = 1;
          ctx.beginPath();
          pts.forEach((pt, idx) => (idx === 0 ? ctx.moveTo(pt.x, pt.yUp) : ctx.lineTo(pt.x, pt.yUp)));
          ctx.stroke();
          ctx.beginPath();
          pts.forEach((pt, idx) => (idx === 0 ? ctx.moveTo(pt.x, pt.yDn) : ctx.lineTo(pt.x, pt.yDn)));
          ctx.stroke();
          ctx.globalAlpha = 0.25;
          ctx.beginPath();
          pts.forEach((pt, idx) => (idx === 0 ? ctx.moveTo(pt.x, pt.yUp2) : ctx.lineTo(pt.x, pt.yUp2)));
          ctx.stroke();
          ctx.beginPath();
          pts.forEach((pt, idx) => (idx === 0 ? ctx.moveTo(pt.x, pt.yDn2) : ctx.lineTo(pt.x, pt.yDn2)));
          ctx.stroke();
          ctx.restore();

          const ax = tsToX(anchorTs);
          const ay = priceToY(drw.p1);
          ctx.fillStyle = drw.color;
          ctx.beginPath();
          ctx.arc(ax, ay, 4, 0, Math.PI * 2);
          ctx.fill();
          if (isSelected) {
            drawSelHandle(ax, ay, drw.color);
          }
          ctx.font = 'bold 9px ui-monospace, SFMono-Regular, monospace';
          ctx.textAlign = 'left';
          const hhmm = formatZoneStamp(anchorTs, activeTz);
          ctx.fillText(`AVWAP @ ${hhmm}`, Math.min(pts[pts.length - 1].x + 4, priceAxisX - 96), pts[pts.length - 1].y);
        }
      }
      ctx.restore();
    }

    // 6. FIXED RANGE VOLUME PROFILE BUTTERFLY CLOUD (Left = Delta color-synced to GEX + / -, Right = Gold Volume Profile, wrapped in super see-through light white box)
    if (showLeftVp && vpSourceInfo.startTs !== null && vpSourceInfo.endTs !== null) {
      const rx0Raw = tsToX(vpSourceInfo.startTs) - colW * 0.5;
      const rx1Raw = tsToX(vpSourceInfo.endTs) + colW * 0.5;
      const rx0 = Math.max(candleLeft, Math.min(candleRight - 14, rx0Raw));
      const rx1 = Math.max(rx0 + 14, Math.min(candleRight, rx1Raw));
      const rangeW = rx1 - rx0;
      const slotH = plotH / Math.max(rowBins, 1);
      const barH = Math.max(1.8, Math.min(slotH - 0.7, 5.2));

      // Tightly wrap the price range of the candles included in the Fixed Range VP
      let rangeMinP = Infinity;
      let rangeMaxP = -Infinity;
      for (let i = 0; i < vpSourceInfo.slice.length; i++) {
        const c = vpSourceInfo.slice[i];
        if (c.l < rangeMinP) rangeMinP = c.l;
        if (c.h > rangeMaxP) rangeMaxP = c.h;
      }
      const boxTop =
        Number.isFinite(rangeMaxP) && rangeMaxP > rangeMinP
          ? Math.max(padTop, Math.min(priceToY(rangeMaxP), priceToY(rangeMinP)))
          : padTop;
      const boxBot =
        Number.isFinite(rangeMinP) && rangeMaxP > rangeMinP
          ? Math.min(padTop + plotH, Math.max(priceToY(rangeMaxP), priceToY(rangeMinP)))
          : padTop + plotH;
      const boxH = Math.max(4, boxBot - boxTop);

      const zeroX = rx0 + rangeW * 0.5;
      const halfW = Math.max(14, Math.min(rangeW * 0.45, 190));

      ctx.save();
      // Super see-through light white box framing the included Volume Profile area
      ctx.fillStyle = isLight ? 'rgba(15, 23, 42, 0.028)' : 'rgba(255, 255, 255, 0.045)';
      ctx.fillRect(rx0, boxTop, rangeW, boxH);
      ctx.strokeStyle = isLight ? 'rgba(15, 23, 42, 0.16)' : 'rgba(255, 255, 255, 0.18)';
      ctx.lineWidth = 1;
      ctx.strokeRect(rx0 + 0.5, boxTop + 0.5, Math.max(0, rangeW - 1), Math.max(0, boxH - 1));

      // Subtle interactive left/right edge highlights on hover/drag
      const isLeftAct = hoveredVpEdge === 'left' || dragStateRef.current.mode === 'drag_vp_left';
      const isRightAct = hoveredVpEdge === 'right' || dragStateRef.current.mode === 'drag_vp_right';
      if (isLeftAct) {
        ctx.strokeStyle = isLight ? 'rgba(15, 23, 42, 0.55)' : 'rgba(255, 255, 255, 0.65)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(Math.round(rx0) + 0.5, boxTop);
        ctx.lineTo(Math.round(rx0) + 0.5, boxBot);
        ctx.stroke();
      }
      if (isRightAct) {
        ctx.strokeStyle = isLight ? 'rgba(15, 23, 42, 0.55)' : 'rgba(255, 255, 255, 0.65)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(Math.round(rx1) + 0.5, boxTop);
        ctx.lineTo(Math.round(rx1) + 0.5, boxBot);
        ctx.stroke();
      }

      // Subtle interactive grab handles centered vertically on the range borders
      const handleY = boxTop + boxH * 0.5;
      ctx.fillStyle = isLight ? 'rgba(15, 23, 42, 0.28)' : 'rgba(255, 255, 255, 0.36)';
      ctx.fillRect(rx0 - 1.5, handleY - 12, 3, 24);
      ctx.fillRect(rx1 - 1.5, handleY - 12, 3, 24);

      if (sideProfiles.vpMax > 1e-6) {
        let rangeNetDelta = 0;
        for (let i = 0; i < rowBins; i++) {
          rangeNetDelta += sideProfiles.ofDeltaByBin[i];
        }

        // Single faint center zero spine (Delta ← | → Volume)
        ctx.strokeStyle = isLight ? 'rgba(71, 85, 105, 0.34)' : 'rgba(255, 255, 255, 0.30)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(Math.round(zeroX) + 0.5, boxTop);
        ctx.lineTo(Math.round(zeroX) + 0.5, boxBot);
        ctx.stroke();

        // Compact header badge centered at top of the box
        if (rangeW >= 96) {
          const leftTxt = `Δ ${fmtSummarySigned(rangeNetDelta)}`;
          const rightTxt = `VOL (${vpSourceInfo.slice.length}c)`;
          ctx.font = 'bold 8.5px ui-monospace, SFMono-Regular, monospace';
          const lw = ctx.measureText(leftTxt).width;
          const rw = ctx.measureText(rightTxt).width;
          const badgeW = lw + rw + 24;
          const badgeX = Math.max(rx0 + 4, Math.min(rx1 - badgeW - 4, zeroX - badgeW * 0.5));
          const badgeY = Math.max(padTop + 3, boxTop + 4);
          ctx.fillStyle = isLight ? 'rgba(255,255,255,0.88)' : 'rgba(9,13,21,0.82)';
          ctx.beginPath();
          ctx.roundRect(badgeX, badgeY, badgeW, 15, 3);
          ctx.fill();
          ctx.strokeStyle = isLight ? 'rgba(15,23,42,0.16)' : 'rgba(255,255,255,0.18)';
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.textBaseline = 'middle';
          ctx.textAlign = 'left';
          ctx.fillStyle = rangeNetDelta >= 0 ? gexPutTextCol : gexCallTextCol;
          ctx.fillText(leftTxt, badgeX + 7, badgeY + 7.5);
          ctx.fillStyle = isLight ? 'rgba(15,23,42,0.3)' : 'rgba(255,255,255,0.28)';
          ctx.fillRect(badgeX + lw + 12, badgeY + 3, 1, 9);
          ctx.fillStyle = gexNetFlipTextCol;
          ctx.fillText(rightTxt, badgeX + lw + 17, badgeY + 7.5);
        }

        // Clip butterfly bars neatly inside the white box
        ctx.save();
        ctx.beginPath();
        ctx.rect(rx0, boxTop, rangeW, boxH);
        ctx.clip();

        for (let i = 0; i < rowBins; i++) {
          const tot = sideProfiles.vpTotals[i];
          const dVal = sideProfiles.ofDeltaByBin[i];
          if (tot <= 1e-6 && Math.abs(dVal) <= 1e-6) continue;
          const pMid = sideProfiles.baseMinP + (i + 0.5) * sideProfiles.binStep;
          const ry = priceToY(pMid);
          if (ry < boxTop - barH - 2 || ry > boxBot + barH + 2) continue;
          const yTop = ry - barH * 0.5;
          const isPoc = i === sideProfiles.vpPocIdx;
          const inVa = i >= sideProfiles.vpVaLo && i <= sideProfiles.vpVaHi;

          // Left wing: Delta Profile (+Δ = same color as +GEX, -Δ = same color as -GEX)
          if (Math.abs(dVal) > 1e-6) {
            const deltaRel = Math.min(1, Math.abs(dVal) / Math.max(sideProfiles.maxAbsOfDelta, 1e-6));
            const deltaLen = Math.max(1.8, halfW * deltaRel);
            const isPosD = dVal >= 0;
            ctx.globalAlpha = isPoc ? 1 : inVa ? 0.94 : 0.58;
            ctx.fillStyle = isPosD ? gexPutBarCol : gexCallBarCol;
            ctx.fillRect(zeroX - deltaLen, yTop, deltaLen, barH);

            // Signed delta readout at prominent levels
            if (Math.abs(dVal) >= sideProfiles.maxAbsOfDelta * 0.45 && barH >= 3.2 && rangeW >= 140) {
              const dTxt = fmtSummarySigned(dVal, true);
              const labelX = zeroX - deltaLen - 4;
              if (labelX - 24 > rx0) {
                ctx.globalAlpha = 1;
                ctx.font = 'bold 8px ui-monospace, SFMono-Regular, monospace';
                ctx.textAlign = 'right';
                ctx.textBaseline = 'middle';
                ctx.strokeStyle = isLight ? 'rgba(255,255,255,0.85)' : 'rgba(10,13,20,0.88)';
                ctx.lineWidth = 2.2;
                ctx.strokeText(dTxt, labelX, ry);
                ctx.fillStyle = isPosD ? gexPutTextCol : gexCallTextCol;
                ctx.fillText(dTxt, labelX, ry);
              }
            }
          }

          // Right wing: Volume Profile (Gold, blue on white_gold colorway)
          if (tot > 1e-6) {
            const vpLen = Math.max(1.8, (tot / sideProfiles.vpMax) * halfW);
            ctx.globalAlpha = isPoc ? 1 : inVa ? 0.88 : 0.44;
            ctx.fillStyle = gexNetFlipBarCol;
            ctx.fillRect(zeroX, yTop, vpLen, barH);

            if (isPoc) {
              ctx.globalAlpha = 1;
              ctx.strokeStyle = gexNetFlipLineCol;
              ctx.lineWidth = 1.1;
              ctx.strokeRect(zeroX, yTop, vpLen, barH);
            }
          }
        }
        ctx.restore();

        // Clean POC hairline spanning the included box
        const pocY = Math.round(priceToY(sideProfiles.vpPocPrice)) + 0.5;
        if (pocY >= boxTop && pocY <= boxBot) {
          ctx.globalAlpha = 0.85;
          ctx.strokeStyle = gexNetFlipLineCol;
          ctx.lineWidth = 1.25;
          ctx.beginPath();
          ctx.moveTo(rx0, pocY);
          ctx.lineTo(rx1, pocY);
          ctx.stroke();
        }
      }
      ctx.restore();
    }

    // 6b. Static Chart-Anchored Butterfly Clouds (up to 3 user-selected clouds: GEX, DEX, and/or Volume/Delta)
    if (
      showGexDeltaCol &&
      gexVisible &&
      activeButterflyPair &&
      chartButterflyGrid &&
      ([0, 1, 2] as const).some((si) => chartButterflyGrid.wings[si] && layout.wingWidths[si] > 0)
    ) {
      const PUT_COL = gexPutBarCol; // Up-candle color (green normally)
      const CALL_COL = gexCallBarCol; // Down-candle color (red normally)
      const NET_COL = gexNetFlipBarCol; // Golden normally, blue on white_gold colorway

      type GreekWing = Extract<NonNullable<(typeof chartButterflyGrid.wings)[number]>, { kind: 'greek' }>;
      type VpWing = Extract<NonNullable<(typeof chartButterflyGrid.wings)[number]>, { kind: 'vp' }>;

      // Super see-through light white box around included candles for any active ready VP/Δ wing
      ([0, 1, 2] as const).forEach((si) => {
        const w = chartButterflyGrid.wings[si];
        if (!w || w.kind !== 'vp' || !w.ready || layout.wingWidths[si] <= 0) return;
        const bx0 = Math.max(candleLeft, tsToX(w.startTs) - colW * 0.5);
        const bx1 = Math.min(candleRight, tsToX(w.endTs) + colW * 0.5);
        const byTop = Math.max(padTop, Math.min(priceToY(w.maxP), priceToY(w.minP)));
        const byBot = Math.min(padTop + plotH, Math.max(priceToY(w.maxP), priceToY(w.minP)));
        if (bx1 > bx0 + 2 && byBot > byTop + 2) {
          ctx.save();
          ctx.fillStyle = isLight ? 'rgba(15, 23, 42, 0.028)' : 'rgba(255, 255, 255, 0.045)';
          ctx.fillRect(bx0, byTop, bx1 - bx0, byBot - byTop);
          ctx.strokeStyle = isLight ? 'rgba(15, 23, 42, 0.14)' : 'rgba(255, 255, 255, 0.16)';
          ctx.lineWidth = 1;
          ctx.strokeRect(Math.round(bx0) + 0.5, Math.round(byTop) + 0.5, Math.max(1, Math.round(bx1 - bx0) - 1), Math.max(1, Math.round(byBot - byTop) - 1));
          ctx.restore();
        }
      });

      const drawCleanButterflyWing = (
        wingMeta: GreekWing,
        zeroX: number,
        wingW: number,
      ) => {
        const wingRows = wingMeta.rows;
        if (wingRows.length === 0) return;
        const metric = wingMeta.meta.metric;
        // Each wing computes its own bar pitch & stable spot-centered maxAbs so one cloud never distorts the other
        const midPriceRef =
          chartButterflyGrid.spotRef > 0
            ? chartButterflyGrid.spotRef
            : wingRows[Math.floor(wingRows.length * 0.5)]?.nqStrike ?? 100;
        const strikePitchPx = Math.max(
          1.5,
          Math.abs(priceToY(midPriceRef) - priceToY(midPriceRef + wingMeta.medianStrikeStep)),
        );
        const singleBarH = Math.max(1.5, Math.min(6, strikePitchPx * 0.46));
        const hoverBandH = Math.max(singleBarH + 4, Math.min(strikePitchPx * 0.9, 14));
        const maxAbs = Math.max(wingMeta.maxAbs || 1, 1);
        const halfW = wingW * 0.49;

        ctx.save();
        ctx.beginPath();
        ctx.rect(zeroX - halfW - 2, padTop, halfW * 2 + 4, plotH);
        ctx.clip();

        // Single faint center zero spine only (no box, no border, no polygon fill, no net polyline, no text)
        ctx.strokeStyle = isLight ? 'rgba(71, 85, 105, 0.32)' : 'rgba(148, 163, 184, 0.36)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(Math.round(zeroX) + 0.5, padTop);
        ctx.lineTo(Math.round(zeroX) + 0.5, padTop + plotH);
        ctx.stroke();

        const isHoveredWing = wingHover?.cloudId === wingMeta.id;
        for (let i = 0; i < wingRows.length; i++) {
          const item = wingRows[i];
          const r = item.row;
          const gy = priceToY(item.nqStrike);
          if (gy < padTop - singleBarH - 2 || gy > padTop + plotH + singleBarH + 2) continue;

          const isHovBar =
            isHoveredWing &&
            wingHover !== null &&
            wingHover.strikeKey === item.strikeKey;

          if (isHovBar) {
            ctx.globalAlpha = 1;
            ctx.fillStyle = isLight ? 'rgba(15, 23, 42, 0.09)' : 'rgba(255, 255, 255, 0.11)';
            ctx.fillRect(zeroX - halfW, gy - hoverBandH * 0.5, halfW * 2, hoverBandH);
          }

          const putV = metric === 'gex' ? (typeof r.put_gex === 'number' ? r.put_gex : null) : (typeof r.put_dex === 'number' ? r.put_dex : null);
          const callV = metric === 'gex' ? (typeof r.call_gex === 'number' ? r.call_gex : null) : (typeof r.call_dex === 'number' ? r.call_dex : null);
          const netV = metric === 'gex' ? r.gex : r.dex;
          const minDrawVal = maxAbs * 0.001;

          ctx.globalAlpha = isHovBar ? 1 : 0.96;
          if (putV !== null && putV < -minDrawVal) {
            const pw = Math.max(1.5, Math.min(halfW, (Math.abs(putV) / maxAbs) * halfW));
            ctx.fillStyle = PUT_COL;
            ctx.fillRect(zeroX - pw, gy - singleBarH * 0.5, pw, singleBarH);
          }
          if (callV !== null && callV > minDrawVal) {
            const cwW = Math.max(1.5, Math.min(halfW, (Math.abs(callV) / maxAbs) * halfW));
            ctx.fillStyle = CALL_COL;
            ctx.fillRect(zeroX, gy - singleBarH * 0.5, cwW, singleBarH);
          }
          if (Math.abs(netV) > minDrawVal) {
            const nw = Math.max(1.5, Math.min(halfW, (Math.abs(netV) / maxAbs) * halfW));
            ctx.fillStyle = NET_COL;
            if (netV < 0) ctx.fillRect(zeroX - nw, gy - singleBarH * 0.5, nw, singleBarH);
            else ctx.fillRect(zeroX, gy - singleBarH * 0.5, nw, singleBarH);
          }
        }
        ctx.restore();
      };

      const drawVpButterflyWing = (wingMeta: VpWing, zeroX: number, wingW: number) => {
        const halfW = wingW * 0.49;
        ctx.save();
        ctx.beginPath();
        ctx.rect(zeroX - halfW - 2, padTop, halfW * 2 + 4, plotH);
        ctx.clip();

        // Single faint center zero spine (matching GEX butterfly)
        ctx.strokeStyle = isLight ? 'rgba(71, 85, 105, 0.32)' : 'rgba(148, 163, 184, 0.36)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(Math.round(zeroX) + 0.5, padTop);
        ctx.lineTo(Math.round(zeroX) + 0.5, padTop + plotH);
        ctx.stroke();

        if (!wingMeta.ready || wingMeta.rows.length === 0) {
          ctx.restore();
          return;
        }

        const binPitchPx = Math.max(
          2,
          Math.abs(priceToY(wingMeta.minP) - priceToY(wingMeta.minP + wingMeta.binStep)),
        );
        const barH = Math.max(1.5, Math.min(7, binPitchPx * 0.72));
        const maxVol = Math.max(wingMeta.maxVol, 1e-6);
        const maxSideD = Math.max(wingMeta.maxSideDelta, 1e-6);
        const isHoveredVp = wingHover?.cloudId === 'volume_delta';

        for (let i = 0; i < wingMeta.rows.length; i++) {
          const item = wingMeta.rows[i];
          const gy = priceToY(item.price);
          if (gy < padTop - barH - 2 || gy > padTop + plotH + barH + 2) continue;

          const isHovBar =
            isHoveredVp && wingHover !== null && wingHover.strikeKey === item.binIdx;
          const isHovDelta = isHovBar && wingHover?.vpSide === 'delta';
          const isHovVol = isHovBar && wingHover?.vpSide === 'volume';

          if (isHovDelta) {
            ctx.globalAlpha = 1;
            ctx.fillStyle = isLight ? 'rgba(15, 23, 42, 0.09)' : 'rgba(255, 255, 255, 0.11)';
            ctx.fillRect(zeroX - halfW, gy - Math.max(barH + 2, binPitchPx * 0.9) * 0.5, halfW, Math.max(barH + 2, binPitchPx * 0.9));
          } else if (isHovVol) {
            ctx.globalAlpha = 1;
            ctx.fillStyle = isLight ? 'rgba(15, 23, 42, 0.09)' : 'rgba(255, 255, 255, 0.11)';
            ctx.fillRect(zeroX, gy - Math.max(barH + 2, binPitchPx * 0.9) * 0.5, halfW, Math.max(barH + 2, binPitchPx * 0.9));
          }

          // LEFT wing: Proportional +Δ (PUT_COL) and −Δ (CALL_COL) side-by-side
          // Total width scales by (pos + neg); each color keeps its true share of the bar.
          // Greater side renders first on the left; smaller side rests on the right against the spine.
          const totalSide = item.posDelta + item.negDelta;
          if (totalSide > maxSideD * 0.002) {
            const totalW = Math.max(2, Math.min(halfW, (totalSide / maxSideD) * halfW));
            const posW = (item.posDelta / totalSide) * totalW;
            const negW = totalW - posW;
            const barY = gy - barH * 0.5;
            ctx.globalAlpha = isHovDelta ? 1 : item.inVa ? 0.96 : 0.72;
            if (item.posDelta >= item.negDelta) {
              if (posW > 0) {
                ctx.fillStyle = PUT_COL;
                ctx.fillRect(zeroX - totalW, barY, posW, barH);
              }
              if (negW > 0) {
                ctx.fillStyle = CALL_COL;
                ctx.fillRect(zeroX - negW, barY, negW, barH);
              }
            } else {
              if (negW > 0) {
                ctx.fillStyle = CALL_COL;
                ctx.fillRect(zeroX - totalW, barY, negW, barH);
              }
              if (posW > 0) {
                ctx.fillStyle = PUT_COL;
                ctx.fillRect(zeroX - posW, barY, posW, barH);
              }
            }
          }

          // RIGHT wing: Volume Profile (Gold — blue on white_gold)
          if (item.vol > maxVol * 0.002) {
            const vw = Math.max(1.5, Math.min(halfW, (item.vol / maxVol) * halfW));
            ctx.globalAlpha = isHovVol ? 1 : item.isPoc ? 1 : item.inVa ? 0.92 : 0.58;
            ctx.fillStyle = NET_COL;
            ctx.fillRect(zeroX, gy - barH * 0.5, vw, barH);
            if (item.isPoc) {
              ctx.strokeStyle = isLight ? '#0f172a' : '#ffffff';
              ctx.lineWidth = 1;
              ctx.strokeRect(zeroX + 0.5, gy - barH * 0.5 + 0.5, Math.max(1, vw - 1), Math.max(1, barH - 1));
            }
          }
        }
        ctx.restore();
      };

      const drawWingLevelLabels = (
        wingMeta: GreekWing,
        zeroX: number,
        wingW: number,
        isRightWingWithLeftNeighbor: boolean,
      ) => {
        if (!showWallLines) return;
        const walls =
          wingMeta.meta.feed === 'daily'
            ? hasButterflySync
              ? liveGexContext.allStaticWalls
              : liveGexContext.staticWalls
            : hasButterflySync
              ? liveGexContext.allDelayedWalls
              : liveGexContext.delayedWalls;
        const shortPfx = wingMeta.meta.feed === 'daily' ? 'D' : '15M';
        const fullPfx = wingMeta.meta.feed === 'daily' ? 'DAILY' : '15M';
        const useCompactLabel = isRightWingWithLeftNeighbor;
        const pfx = useCompactLabel ? shortPfx : fullPfx;
        const candidates: Array<{
          kind: 'CW' | 'PW' | 'FLIP';
          price: number;
          text: string;
          borderCol: string;
          textCol: string;
          trueY: number;
          drawY: number;
        }> = [];
        const addItem = (
          kind: 'CW' | 'PW' | 'FLIP',
          price: number | null,
          borderCol: string,
          textCol: string,
        ) => {
          if (price === null || !Number.isFinite(price) || price < chartStats.minP || price > chartStats.maxP) return;
          const trueY = Math.round(priceToY(price)) + 0.5;
          if (trueY < padTop + 10 || trueY > padTop + plotH - 10) return;
          const priceStr = price >= 1000 ? price.toFixed(0) : fmtAxisPrice(price);
          candidates.push({
            kind,
            price,
            text: `${pfx} ${kind} ${priceStr}`,
            borderCol,
            textCol,
            trueY,
            drawY: trueY,
          });
        };
        if (gexLevelFilter.showCw) addItem('CW', walls.cw, gexCallLineCol, gexCallTextCol);
        if (gexLevelFilter.showPw) addItem('PW', walls.pw, gexPutLineCol, gexPutTextCol);
        if (gexLevelFilter.showFlip) addItem('FLIP', walls.flip, gexNetFlipLineCol, gexNetFlipTextCol);
        if (candidates.length === 0) return;

        // Independent per-wing vertical nudging so all 3 labels (CW, PW, FLIP) stay visible and readable
        const badgeH = 20;
        const minGap = badgeH + 3;
        candidates.sort((a, b) => a.trueY - b.trueY);
        for (let i = 1; i < candidates.length; i++) {
          if (candidates[i].drawY - candidates[i - 1].drawY < minGap) {
            candidates[i].drawY = candidates[i - 1].drawY + minGap;
          }
        }
        const maxBottom = padTop + plotH - badgeH * 0.5 - 3;
        if (candidates[candidates.length - 1].drawY > maxBottom) {
          candidates[candidates.length - 1].drawY = maxBottom;
          for (let i = candidates.length - 2; i >= 0; i--) {
            if (candidates[i + 1].drawY - candidates[i].drawY < minGap) {
              candidates[i].drawY = candidates[i + 1].drawY - minGap;
            }
          }
        }
        const minTop = padTop + badgeH * 0.5 + 3;
        if (candidates[0].drawY < minTop) {
          candidates[0].drawY = minTop;
          for (let i = 1; i < candidates.length; i++) {
            if (candidates[i].drawY - candidates[i - 1].drawY < minGap) {
              candidates[i].drawY = candidates[i - 1].drawY + minGap;
            }
          }
        }

        const wingLeftEdge = zeroX - wingW * 0.5;
        const badgeFont = useCompactLabel
          ? '800 9.5px ui-monospace, SFMono-Regular, monospace'
          : '800 10.5px ui-monospace, SFMono-Regular, monospace';
        const padX = useCompactLabel ? 6 : 8;
        const accentW = 3;

        ctx.save();
        ctx.font = badgeFont;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';

        const spotRefLbl = chartButterflyGrid.spotRef > 0 ? chartButterflyGrid.spotRef : liveSpot;
        const spotTolLbl = sideProfiles.wallTol;
        for (const item of candidates) {
          const isSpotInside = spotRefLbl > 0 && Math.abs(spotRefLbl - item.price) <= spotTolLbl;
          const labelTxt = isSpotInside ? `● ${item.text}` : item.text;
          const tw = measureCached(badgeFont, labelTxt);
          const badgeW = accentW + padX + tw + padX;
          const bx = Math.max(candleLeft + 4, wingLeftEdge - badgeW - 8);
          const by = item.drawY - badgeH * 0.5;

          // Thin connector line linking badge directly to its exact strike line at the wing's left edge
          ctx.strokeStyle = item.borderCol;
          ctx.lineWidth = isSpotInside ? 1.8 : 1.25;
          ctx.globalAlpha = 0.85;
          ctx.setLineDash([]);
          ctx.beginPath();
          ctx.moveTo(bx + badgeW, item.drawY);
          if (Math.abs(item.drawY - item.trueY) > 1.5) {
            ctx.lineTo(wingLeftEdge - 4, item.trueY);
          }
          ctx.lineTo(wingLeftEdge, item.trueY);
          ctx.stroke();

          // Prominent pill badge with solid high-contrast backing, left color bar, and crisp border
          ctx.globalAlpha = 1;
          ctx.shadowColor = isLight ? 'rgba(15, 23, 42, 0.14)' : 'rgba(0, 0, 0, 0.6)';
          ctx.shadowBlur = 6;
          ctx.fillStyle = isLight ? 'rgba(255, 255, 255, 0.97)' : 'rgba(7, 10, 17, 0.96)';
          ctx.beginPath();
          ctx.roundRect(bx, by, badgeW, badgeH, 4);
          ctx.fill();
          ctx.shadowBlur = 0;

          // Left accent stripe
          ctx.fillStyle = item.borderCol;
          ctx.beginPath();
          ctx.roundRect(bx, by, accentW, badgeH, [4, 0, 0, 4]);
          ctx.fill();

          // Border
          ctx.strokeStyle = item.borderCol;
          ctx.lineWidth = isSpotInside ? 2 : 1.5;
          ctx.beginPath();
          ctx.roundRect(bx, by, badgeW, badgeH, 4);
          ctx.stroke();

          // Crisp bold label text
          ctx.fillStyle = item.textCol;
          ctx.fillText(labelTxt, bx + accentW + padX, item.drawY + 0.5);
        }
        ctx.restore();
      };

      // Draw all active wings first
      ([0, 1, 2] as const).forEach((si) => {
        const w = chartButterflyGrid.wings[si];
        const ww = layout.wingWidths[si];
        const zx = layout.wingZeros[si];
        if (!w || ww <= 0) return;
        if (w.kind === 'greek') {
          drawCleanButterflyWing(w, zx, ww);
        } else {
          drawVpButterflyWing(w, zx, ww);
        }
      });

      // Draw prominent CW / PW / FLIP badges after all wings so they are never covered by bars
      let seenLeftGreek = false;
      ([0, 1, 2] as const).forEach((si) => {
        const w = chartButterflyGrid.wings[si];
        const ww = layout.wingWidths[si];
        const zx = layout.wingZeros[si];
        if (!w || ww <= 0 || w.kind !== 'greek') return;
        drawWingLevelLabels(w, zx, ww, seenLeftGreek);
        seenLeftGreek = true;
      });
    }

    // 6c. Right-Edge Resting Orders (Green Buyers / Red Sellers flush left of Price Axis; read live from domBookRef to keep 1ms sweeps zero-overhead)
    if (effectiveDomActive && domEdgeW > 0) {
      const domMaxBarW = Math.max(28, domEdgeW - 4);
      const labelThreshold = Math.max(0.1, domCfg.labelMinSize);
      const minDomSize = Math.max(0, domCfg.minSizeFilter || 0);
      const maxDomLevels = Math.max(10, Math.min(200, domCfg.maxLevels || 120));
      const spotDomBasis =
        !replayActive && liveSpot > 0
          ? liveSpot
          : vis[vis.length - 1]?.c || activeCandles[activeCandles.length - 1]?.c || 0;

      type DomDrawItem = { price: number; size: number; isBid: boolean; dy: number };
      const rawDomItems: DomDrawItem[] = [];
      const liveBidList: Array<{ price: number; size: number }> = [];
      const liveAskList: Array<{ price: number; size: number }> = [];

      for (const b of domBookRef.current.bids.values()) {
        if (b.size < minDomSize) continue;
        if (spotDomBasis > 0 && b.price >= spotDomBasis - 1e-6) continue;
        if (b.price >= chartStats.minP && b.price <= chartStats.maxP) {
          liveBidList.push(b);
        }
      }
      for (const a of domBookRef.current.asks.values()) {
        if (a.size < minDomSize) continue;
        if (spotDomBasis > 0 && a.price <= spotDomBasis + 1e-6) continue;
        if (a.price >= chartStats.minP && a.price <= chartStats.maxP) {
          liveAskList.push(a);
        }
      }
      liveBidList.sort((a, b) => b.price - a.price);
      liveAskList.sort((a, b) => a.price - b.price);

      const shownBids = liveBidList.slice(0, maxDomLevels);
      const shownAsks = liveAskList.slice(0, maxDomLevels);
      for (const b of shownBids) {
        const dy = priceToY(b.price);
        if (dy >= padTop + 2 && dy <= padTop + plotH - 2) {
          rawDomItems.push({ price: b.price, size: b.size, isBid: true, dy });
        }
      }
      for (const a of shownAsks) {
        const dy = priceToY(a.price);
        if (dy >= padTop + 2 && dy <= padTop + plotH - 2) {
          rawDomItems.push({ price: a.price, size: a.size, isBid: false, dy });
        }
      }

      // Deduplicate only ultra-dense sub-1.2px rows keeping largest actual level so deep books show far more levels
      const slotMap = new Map<string, DomDrawItem>();
      for (const item of rawDomItems) {
        const slot = Math.round(item.dy / 1.2);
        const k = `${item.isBid ? 'B' : 'A'}:${slot}`;
        const prev = slotMap.get(k);
        if (!prev || item.size > prev.size) {
          slotMap.set(k, { ...item });
        }
      }

      const domItems = Array.from(slotMap.values());
      let peakDomSize = 1e-6;
      for (const d of domItems) {
        if (d.size > peakDomSize) peakDomSize = d.size;
      }

      // Subtle DOM lane spine & backing flush against right price axis
      ctx.save();
      ctx.fillStyle = isLight ? 'rgba(241, 245, 249, 0.28)' : 'rgba(8, 11, 17, 0.28)';
      ctx.fillRect(domLeft, padTop, domEdgeW, plotH);
      ctx.strokeStyle = isLight ? 'rgba(100,116,139,0.28)' : 'rgba(148,163,184,0.22)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(domRight - 0.5, padTop);
      ctx.lineTo(domRight - 0.5, padTop + plotH);
      ctx.stroke();

      // Adaptive thin bar thickness matching dense DOM histogram
      const barH = Math.max(1.6, Math.min(3.4, plotH / Math.max(domItems.length * 1.45, 42)));

      // Draw all bars in price order strictly proportional to actual size
      for (const entry of domItems) {
        const isLarge = entry.size >= labelThreshold;
        const bw = Math.max(2, (entry.size / peakDomSize) * domMaxBarW);
        const bx = domRight - bw;
        const by = Math.round(entry.dy - barH * 0.5);

        ctx.fillStyle = entry.isBid
          ? isLarge
            ? isLight
              ? 'rgba(22, 163, 74, 0.92)'
              : 'rgba(34, 197, 94, 0.90)'
            : isLight
              ? 'rgba(22, 163, 74, 0.62)'
              : 'rgba(34, 197, 94, 0.60)'
          : isLarge
            ? isLight
              ? 'rgba(220, 38, 38, 0.92)'
              : 'rgba(239, 68, 68, 0.90)'
            : isLight
              ? 'rgba(220, 38, 38, 0.62)'
              : 'rgba(239, 68, 68, 0.60)';
        ctx.fillRect(bx, by, bw, barH);

        if (isLarge) {
          ctx.fillStyle = entry.isBid ? '#4ade80' : '#f87171';
          ctx.fillRect(bx, by, Math.min(2, bw), barH);
        }
      }

      // Highlight Best Bid & Best Ask spread boundaries cleanly inside DOM lane
      const topBidP = liveBidList[0]?.price;
      const topAskP = liveAskList[0]?.price;
      if (topBidP && topBidP >= chartStats.minP && topBidP <= chartStats.maxP) {
        const yB = Math.round(priceToY(topBidP)) + 0.5;
        ctx.strokeStyle = 'rgba(34, 197, 94, 0.55)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(domLeft, yB);
        ctx.lineTo(domRight, yB);
        ctx.stroke();
      }
      if (topAskP && topAskP >= chartStats.minP && topAskP <= chartStats.maxP) {
        const yA = Math.round(priceToY(topAskP)) + 0.5;
        ctx.strokeStyle = 'rgba(239, 68, 68, 0.55)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(domLeft, yA);
        ctx.lineTo(domRight, yA);
        ctx.stroke();
      }

      // Place non-colliding exact numeric size labels + #21 Pull/Stack net delta at bar tips
      const placedLabelYs: number[] = [];
      const labeledItems = domItems.filter((d) => d.size >= labelThreshold).sort((a, b) => b.size - a.size);
      for (const entry of labeledItems) {
        if (placedLabelYs.some((py) => Math.abs(py - entry.dy) < 10)) continue;
        placedLabelYs.push(entry.dy);
        const bw = Math.max(2, (entry.size / peakDomSize) * domMaxBarW);
        const bx = domRight - bw;
        const sizeLbl =
          entry.size >= 1000
            ? `${(entry.size / 1000).toFixed(1)}k`
            : entry.size >= 10
              ? Math.round(entry.size).toString()
              : entry.size.toFixed(1);
        const k = `${entry.isBid ? 'B' : 'A'}:${Math.round(entry.price * 10000)}`;
        const diffVal = domCfg.showPullStack ? domDiffMapRef.current.get(k) : undefined;
        const diffLbl =
          diffVal !== undefined && Math.abs(diffVal) >= 1
            ? ` ${diffVal > 0 ? '+' : ''}${Math.round(diffVal)}`
            : '';
        const lbl = `${sizeLbl}${diffLbl}`;
        ctx.font = 'bold 8.5px ui-monospace, SFMono-Regular, monospace';
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        const textX = Math.max(candleLeft + 26, bx - 4);
        ctx.strokeStyle = isLight ? 'rgba(255,255,255,0.88)' : 'rgba(10,13,20,0.92)';
        ctx.lineWidth = 2.5;
        ctx.strokeText(lbl, textX, entry.dy);
        ctx.fillStyle = entry.isBid
          ? isLight
            ? '#15803d'
            : '#4ade80'
          : isLight
            ? '#b91c1c'
            : '#f87171';
        ctx.fillText(lbl, textX, entry.dy);
      }

      ctx.restore();
    }

    ctx.restore(); // end main plot clip

    // 8. Right Price Axis Labels
    ctx.font = '10.5px ui-monospace, SFMono-Regular, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = textMuted;
    for (let i = 1; i < rowBins; i += labelStep) {
      const p = chartStats.minP + ((i + 0.5) / rowBins) * (chartStats.maxP - chartStats.minP);
      const y = priceToY(p);
      ctx.fillText(fmtAxisPrice(p), priceAxisX + 6, y);
    }

    // 8b. Synchronized Bottom CVD & Bar Delta Histogram Sub-Pane (with Automatic Bull/Bear Divergence Markers)
    const cvdY0 = padTop + plotH;
    if (showCvdPane && cvdPaneH > 0) {
      const cPadT = 14;
      const cPadB = 6;
      const cInnerH = Math.max(24, cvdPaneH - cPadT - cPadB);
      ctx.fillStyle = isLight ? '#f8fafc' : '#080c13';
      ctx.fillRect(0, cvdY0, width, cvdPaneH);
      ctx.strokeStyle = borderCol;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, cvdY0 + 0.5);
      ctx.lineTo(width, cvdY0 + 0.5);
      ctx.stroke();

      let maxBarAbsD = 1e-6;
      let minCvdV = Number.POSITIVE_INFINITY;
      let maxCvdV = Number.NEGATIVE_INFINITY;
      for (const s of sumSlice) {
        maxBarAbsD = Math.max(maxBarAbsD, Math.abs(s.delta));
        minCvdV = Math.min(minCvdV, s.cumDelta);
        maxCvdV = Math.max(maxCvdV, s.cumDelta);
      }
      if (!Number.isFinite(minCvdV) || !Number.isFinite(maxCvdV)) {
        minCvdV = -1;
        maxCvdV = 1;
      }
      const cvdSpan = Math.max(maxCvdV - minCvdV, 1e-4);
      const cvdToY = (v: number) => cvdY0 + cPadT + ((maxCvdV - v) / cvdSpan) * cInnerH;
      const zeroCvdY = Math.min(cvdY0 + cvdPaneH - cPadB, Math.max(cvdY0 + cPadT, cvdToY(0)));
      const zeroHistY = cvdY0 + cPadT + cInnerH * 0.5;

      // Subtle zero baseline for CVD
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = isLight ? 'rgba(100,116,139,0.4)' : 'rgba(148,163,184,0.28)';
      ctx.beginPath();
      ctx.moveTo(candleLeft, Math.round(zeroCvdY) + 0.5);
      ctx.lineTo(priceAxisX, Math.round(zeroCvdY) + 0.5);
      ctx.stroke();
      ctx.restore();

      ctx.save();
      ctx.beginPath();
      ctx.rect(candleLeft, cvdY0, Math.max(priceAxisX - candleLeft, 1), cvdPaneH);
      ctx.clip();

      // Per-bar Delta histogram bars
      const histHalfH = cInnerH * 0.42;
      const barW = Math.max(1.5, Math.min(colW * 0.56, 20));
      for (let i = 0; i < nCandles; i++) {
        const s = sumSlice[i];
        if (!s) continue;
        const bx = candleLeft + (i + visibleWindow.firstBarSlot + 0.5) * colW - barW * 0.5;
        const bh = Math.max(1, (Math.abs(s.delta) / maxBarAbsD) * histHalfH);
        ctx.fillStyle =
          s.delta >= 0
            ? isLight
              ? 'rgba(16, 185, 129, 0.36)'
              : 'rgba(45, 212, 191, 0.34)'
            : isLight
              ? 'rgba(239, 68, 68, 0.36)'
              : 'rgba(244, 63, 94, 0.34)';
        if (s.delta >= 0) ctx.fillRect(bx, zeroHistY - bh, barW, bh);
        else ctx.fillRect(bx, zeroHistY, barW, bh);
      }

      // Cumulative CVD polyline
      if (sumSlice.length > 1) {
        ctx.save();
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        for (let i = 0; i < sumSlice.length; i++) {
          const px = candleLeft + (i + visibleWindow.firstBarSlot + 0.5) * colW;
          const py = cvdToY(sumSlice[i].cumDelta);
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.stroke();
        ctx.restore();

        // Automatic 5-bar Pivot Bullish/Bearish CVD Divergence Detection
        let prevLowIdx = -1;
        let prevHighIdx = -1;
        for (let i = 2; i < nCandles - 2; i++) {
          const isLowPivot =
            vis[i].l <= vis[i - 1].l && vis[i].l <= vis[i - 2].l && vis[i].l <= vis[i + 1].l && vis[i].l <= vis[i + 2].l;
          const isHighPivot =
            vis[i].h >= vis[i - 1].h && vis[i].h >= vis[i - 2].h && vis[i].h >= vis[i + 1].h && vis[i].h >= vis[i + 2].h;
          if (isLowPivot) {
            if (prevLowIdx >= 0 && i - prevLowIdx >= 3 && vis[i].l < vis[prevLowIdx].l && sumSlice[i].cumDelta > sumSlice[prevLowIdx].cumDelta) {
              const px = candleLeft + (i + visibleWindow.firstBarSlot + 0.5) * colW;
              const py = cvdToY(sumSlice[i].cumDelta);
              ctx.fillStyle = '#10b981';
              ctx.font = 'bold 8.5px ui-monospace, SFMono-Regular, monospace';
              ctx.textAlign = 'center';
              ctx.fillText('DIV↑', px, Math.min(cvdY0 + cvdPaneH - 4, py + 9));
            }
            prevLowIdx = i;
          }
          if (isHighPivot) {
            if (prevHighIdx >= 0 && i - prevHighIdx >= 3 && vis[i].h > vis[prevHighIdx].h && sumSlice[i].cumDelta < sumSlice[prevHighIdx].cumDelta) {
              const px = candleLeft + (i + visibleWindow.firstBarSlot + 0.5) * colW;
              const py = cvdToY(sumSlice[i].cumDelta);
              ctx.fillStyle = '#f43f5e';
              ctx.font = 'bold 8.5px ui-monospace, SFMono-Regular, monospace';
              ctx.textAlign = 'center';
              ctx.fillText('DIV↓', px, Math.max(cvdY0 + 11, py - 5));
            }
            prevHighIdx = i;
          }
        }
      }
      ctx.restore();

      // Labels in Left + Right margins
      const lastCvdVal = sumSlice[sumSlice.length - 1]?.cumDelta ?? 0;
      ctx.fillStyle = textMuted;
      ctx.font = 'bold 8.5px ui-monospace, SFMono-Regular, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('CVD Δ', padLeft * 0.5, cvdY0 + cvdPaneH * 0.5);

      ctx.fillStyle = isLight ? '#0f172a' : 'rgba(15, 23, 42, 0.85)';
      ctx.fillRect(candleLeft + 4, cvdY0 + 2, 134, 12);
      ctx.fillStyle = lastCvdVal >= 0 ? '#2dd4bf' : '#fb7185';
      ctx.textAlign = 'left';
      ctx.fillText(`CVD ${fmtSummarySigned(lastCvdVal, true)} (Bar Δ Hist)`, candleLeft + 7, cvdY0 + 8.5);

      ctx.fillStyle = textMuted;
      ctx.fillText(fmtSummarySigned(maxCvdV, true), priceAxisX + 5, cvdY0 + cPadT);
      ctx.fillText(fmtSummarySigned(minCvdV, true), priceAxisX + 5, cvdY0 + cvdPaneH - cPadB);
    }

    // 8c. Working RSI Sub-Pane with OB/OS Shaded Bands
    const rsiY0 = padTop + plotH + cvdPaneH;
    if (rsiPaneH > 0 && visibleWindow.rsiSlice.length > 0) {
      const rPadT = 12;
      const rPadB = 6;
      const rInnerH = Math.max(20, rsiPaneH - rPadT - rPadB);
      const rsiToY = (v: number) => rsiY0 + rPadT + ((100 - Math.max(0, Math.min(100, v))) / 100) * rInnerH;

      ctx.fillStyle = isLight ? '#f8fafc' : '#080c13';
      ctx.fillRect(0, rsiY0, width, rsiPaneH);
      ctx.strokeStyle = borderCol;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, rsiY0 + 0.5);
      ctx.lineTo(width, rsiY0 + 0.5);
      ctx.stroke();

      const yOb = rsiToY(rsiCfg.ob);
      const yOs = rsiToY(rsiCfg.os);
      const yMid = rsiToY(50);

      // OB/OS shaded band
      ctx.fillStyle = isLight ? 'rgba(139, 92, 246, 0.08)' : 'rgba(139, 92, 246, 0.11)';
      ctx.fillRect(candleLeft, yOb, Math.max(priceAxisX - candleLeft, 1), Math.max(1, yOs - yOb));

      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = 'rgba(244, 63, 94, 0.45)';
      ctx.beginPath();
      ctx.moveTo(candleLeft, Math.round(yOb) + 0.5);
      ctx.lineTo(priceAxisX, Math.round(yOb) + 0.5);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(16, 185, 129, 0.45)';
      ctx.beginPath();
      ctx.moveTo(candleLeft, Math.round(yOs) + 0.5);
      ctx.lineTo(priceAxisX, Math.round(yOs) + 0.5);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.25)';
      ctx.beginPath();
      ctx.moveTo(candleLeft, Math.round(yMid) + 0.5);
      ctx.lineTo(priceAxisX, Math.round(yMid) + 0.5);
      ctx.stroke();
      ctx.restore();

      ctx.save();
      ctx.beginPath();
      ctx.rect(candleLeft, rsiY0, Math.max(priceAxisX - candleLeft, 1), rsiPaneH);
      ctx.clip();
      ctx.strokeStyle = '#a78bfa';
      ctx.lineWidth = 1.65;
      ctx.beginPath();
      const rsiSlice = visibleWindow.rsiSlice;
      for (let i = 0; i < rsiSlice.length; i++) {
        const px = candleLeft + (i + visibleWindow.firstBarSlot + 0.5) * colW;
        const py = rsiToY(rsiSlice[i]);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
      ctx.restore();

      const lastRsi = rsiSlice[rsiSlice.length - 1] ?? 50;
      ctx.fillStyle = textMuted;
      ctx.font = 'bold 8.5px ui-monospace, SFMono-Regular, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(`RSI(${rsiCfg.period})`, padLeft * 0.5, rsiY0 + rsiPaneH * 0.5);

      ctx.fillStyle = isLight ? '#0f172a' : 'rgba(15, 23, 42, 0.85)';
      ctx.fillRect(candleLeft + 4, rsiY0 + 2, 118, 12);
      ctx.fillStyle = lastRsi >= rsiCfg.ob ? '#fb7185' : lastRsi <= rsiCfg.os ? '#34d399' : '#c4b5fd';
      ctx.textAlign = 'left';
      ctx.fillText(`RSI ${lastRsi.toFixed(1)} (${rsiCfg.os}/${rsiCfg.ob})`, candleLeft + 7, rsiY0 + 8.5);

      ctx.fillStyle = textMuted;
      ctx.fillText(String(rsiCfg.ob), priceAxisX + 5, yOb);
      ctx.fillText(String(rsiCfg.os), priceAxisX + 5, yOs);
    }

    // 8d. #5 PineScript Indicator Sub-Pane (ATR / Custom Oscillator)
    const subOverlayY0 = padTop + plotH + cvdPaneH + rsiPaneH;
    const subOverlays = overlaySeries.filter((s) => s.pane === 'sub' && s.points.length > 0);
    if (overlaySubPaneH > 0 && subOverlays.length > 0 && vis.length > 0) {
      const oPadT = 12;
      const oPadB = 6;
      const oInnerH = Math.max(18, overlaySubPaneH - oPadT - oPadB);
      const minVisT = vis[0].t - barStepMs;
      const maxVisT = (vis[vis.length - 1].T || vis[vis.length - 1].t) + barStepMs;

      let minOv = Number.POSITIVE_INFINITY;
      let maxOv = Number.NEGATIVE_INFINITY;
      for (const ser of subOverlays) {
        for (const pt of ser.points) {
          if (pt.t >= minVisT && pt.t <= maxVisT && Number.isFinite(pt.v)) {
            if (pt.v < minOv) minOv = pt.v;
            if (pt.v > maxOv) maxOv = pt.v;
          }
        }
      }
      if (!Number.isFinite(minOv) || maxOv <= minOv) {
        minOv = 0;
        maxOv = 1;
      }
      const ovSpan = Math.max(maxOv - minOv, 1e-6);
      const ovToY = (v: number) => subOverlayY0 + oPadT + ((maxOv - v) / ovSpan) * oInnerH;

      ctx.fillStyle = isLight ? '#f8fafc' : '#080c13';
      ctx.fillRect(0, subOverlayY0, width, overlaySubPaneH);
      ctx.strokeStyle = borderCol;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, subOverlayY0 + 0.5);
      ctx.lineTo(width, subOverlayY0 + 0.5);
      ctx.stroke();

      ctx.save();
      ctx.beginPath();
      ctx.rect(candleLeft, subOverlayY0, Math.max(priceAxisX - candleLeft, 1), overlaySubPaneH);
      ctx.clip();
      for (const ser of subOverlays) {
        ctx.strokeStyle = ser.color;
        ctx.lineWidth = 1.5;
        if (ser.style === 'dashed') ctx.setLineDash([5, 4]);
        else ctx.setLineDash([]);
        ctx.beginPath();
        let started = false;
        for (const pt of ser.points) {
          if (pt.t < minVisT || pt.t > maxVisT || !Number.isFinite(pt.v)) continue;
          const px = tsToX(pt.t);
          const py = ovToY(pt.v);
          if (!started) {
            ctx.moveTo(px, py);
            started = true;
          } else {
            ctx.lineTo(px, py);
          }
        }
        if (started) ctx.stroke();
      }
      ctx.setLineDash([]);
      ctx.restore();

      ctx.fillStyle = textMuted;
      ctx.font = 'bold 8.5px ui-monospace, SFMono-Regular, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(subOverlays[0].label.slice(0, 7), padLeft * 0.5, subOverlayY0 + overlaySubPaneH * 0.5);
      ctx.textAlign = 'left';
      ctx.fillStyle = subOverlays[0].color;
      ctx.fillText(subOverlays.map((s) => s.label).join(' · '), candleLeft + 7, subOverlayY0 + 8.5);
      ctx.fillStyle = textMuted;
      ctx.fillText(fmtAxisPrice(maxOv), priceAxisX + 5, subOverlayY0 + oPadT);
      ctx.fillText(fmtAxisPrice(minOv), priceAxisX + 5, subOverlayY0 + overlaySubPaneH - oPadB);
    }

    // 9. TRADER DALE SUMMARY MATRIX TABLE (4-Row: Delta / Cum Δ / Delta % / Vol — #17)
    const sumY0 = padTop + plotH + cvdPaneH + rsiPaneH + overlaySubPaneH;
    const sliceHasRealTaker = sumSlice.some((s) => s.hasRealDelta);
    const summaryLabels =
      exactTicksOnly || sliceHasRealTaker ? ['Delta', 'Cum Δ', 'Delta %', 'Vol'] : ['Bias*', 'Cum*', 'Bias %', 'Vol'];

    let maxAbsDelta = 1;
    let maxAbsCumDelta = 1;
    for (const s of sumSlice) {
      if (exactTicksOnly && !s.hasRealDelta) continue;
      maxAbsDelta = Math.max(maxAbsDelta, Math.abs(s.delta));
      maxAbsCumDelta = Math.max(maxAbsCumDelta, Math.abs(s.cumDelta));
    }

    ctx.fillStyle = isLight ? '#ffffff' : '#0b0f17';
    ctx.fillRect(0, sumY0, priceAxisX, footerH);

    ctx.fillStyle = isLight ? '#e2e8f0' : '#131a26';
    ctx.fillRect(0, sumY0, candleLeft, summaryRowsCount * summaryRowH);
    ctx.font = '600 9px ui-sans-serif, system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    for (let r = 0; r < summaryRowsCount; r++) {
      const ry = sumY0 + r * summaryRowH;
      ctx.fillStyle = textPrimary;
      ctx.fillText(summaryLabels[r], 5, ry + summaryRowH * 0.5);
    }

    const groupSize = colW >= 24 ? 1 : Math.max(2, Math.ceil(34 / Math.max(colW, 2)));
    const compactText = colW * groupSize < 44;
    const sumFontSize = colW * groupSize >= 52 ? 10 : colW * groupSize >= 34 ? 9 : 8;

    const groupBordersX: number[] = [];
    ctx.save();
    ctx.beginPath();
    ctx.rect(candleLeft, sumY0, Math.max(priceAxisX - candleLeft, 1), summaryRowsCount * summaryRowH);
    ctx.clip();
    for (let gStart = 0; gStart < nCandles; gStart += groupSize) {
      const gEnd = Math.min(nCandles, gStart + groupSize);
      const gx = candleLeft + (gStart + visibleWindow.firstBarSlot) * colW;
      const gw = (gEnd - gStart) * colW;
      if (groupBordersX.length === 0) groupBordersX.push(gx);
      groupBordersX.push(gx + gw);

      const sliceGrp = sumSlice.slice(gStart, gEnd);
      if (!sliceGrp.length) continue;

      let deltaSum = 0;
      let volSum = 0;
      let grpHasVolData = false;
      for (const s of sliceGrp) {
        if (s.hasVolumeData && (!exactTicksOnly || s.hasRealDelta)) {
          grpHasVolData = true;
          deltaSum += s.delta;
        }
        volSum += s.vol;
      }
      const lastItem = sliceGrp[sliceGrp.length - 1];
      const deltaPctVal = volSum > 1e-6 && grpHasVolData ? (deltaSum / volSum) * 100 : 0;
      const vals = [
        grpHasVolData ? fmtSummarySigned(deltaSum, compactText) : exactTicksOnly ? '—' : '0',
        lastItem.hasCumData ? fmtSummarySigned(lastItem.cumDelta, compactText) : exactTicksOnly ? '—' : '0',
        grpHasVolData ? `${deltaPctVal >= 0 ? '+' : ''}${Math.round(deltaPctVal)}%` : exactTicksOnly ? '—' : '0%',
        fmtSummaryUnsigned(volSum, compactText),
      ];

      for (let r = 0; r < summaryRowsCount; r++) {
        const logicalRow = r === 0 ? 2 : r === 1 ? 5 : r === 2 ? 6 : 7;
        const ry = sumY0 + r * summaryRowH;
        let cellBg = isLight ? '#ffffff' : '#0b0f17';
        if (logicalRow === 2 && grpHasVolData) {
          const t = Math.min(Math.abs(deltaSum / Math.max(sliceGrp.length, 1)) / maxAbsDelta, 1);
          if (deltaSum >= 0) cellBg = isLight ? (t > 0.55 ? '#16a34a' : t > 0.2 ? '#86efac' : '#dcfce7') : 'rgba(34,197,94,0.38)';
          else cellBg = isLight ? (t > 0.55 ? '#dc2626' : t > 0.2 ? '#fca5a5' : '#fee2e2') : 'rgba(239,68,68,0.42)';
        } else if (logicalRow === 5 && lastItem.hasCumData) {
          const t = Math.min(Math.abs(lastItem.cumDelta) / maxAbsCumDelta, 1);
          if (lastItem.cumDelta >= 0) cellBg = isLight ? (t > 0.55 ? '#15803d' : t > 0.2 ? '#4ade80' : '#bbf7d0') : 'rgba(34,197,94,0.35)';
          else cellBg = isLight ? (t > 0.55 ? '#dc2626' : t > 0.2 ? '#f87171' : '#fecaca') : 'rgba(239,68,68,0.35)';
        } else if (logicalRow === 6 && grpHasVolData) {
          const absP = Math.min(1, Math.abs(deltaPctVal) / 45);
          if (deltaPctVal >= 0) cellBg = isLight ? (absP > 0.5 ? '#bbf7d0' : '#f0fdf4') : `rgba(16,185,129,${(0.12 + absP * 0.28).toFixed(2)})`;
          else cellBg = isLight ? (absP > 0.5 ? '#fecaca' : '#fef2f2') : `rgba(244,63,94,${(0.12 + absP * 0.28).toFixed(2)})`;
        } else if (logicalRow === 7) {
          cellBg = isLight ? '#e2e8f0' : '#131a26';
        }

        ctx.fillStyle = cellBg;
        ctx.fillRect(gx, ry, gw, summaryRowH);

        const darkCellLightMode =
          isLight &&
          ((logicalRow === 2 && grpHasVolData && Math.abs(deltaSum / Math.max(sliceGrp.length, 1)) / maxAbsDelta > 0.55) ||
            (logicalRow === 5 && lastItem.hasCumData && Math.abs(lastItem.cumDelta) / maxAbsCumDelta > 0.55));
        ctx.fillStyle = darkCellLightMode ? '#ffffff' : textPrimary;
        ctx.font = `${logicalRow === 2 || logicalRow === 5 ? 'bold' : '500'} ${sumFontSize}px ui-monospace, SFMono-Regular, monospace`;
        ctx.textBaseline = 'middle';
        if (gw >= 46) {
          ctx.textAlign = 'right';
          ctx.fillText(vals[r], gx + gw - 5, ry + summaryRowH * 0.5);
        } else {
          ctx.textAlign = 'center';
          ctx.fillText(vals[r], gx + gw * 0.5, ry + summaryRowH * 0.5);
        }
      }
    }

    ctx.strokeStyle = isLight ? '#94a3b8' : '#263244';
    ctx.lineWidth = 1;
    for (const bx of groupBordersX) {
      const lx = Math.round(bx) + 0.5;
      ctx.beginPath();
      ctx.moveTo(lx, sumY0);
      ctx.lineTo(lx, sumY0 + summaryRowsCount * summaryRowH);
      ctx.stroke();
    }
    ctx.restore();

    ctx.strokeStyle = isLight ? '#94a3b8' : '#263244';
    ctx.lineWidth = 1;
    for (let r = 0; r <= summaryRowsCount; r++) {
      const ry = sumY0 + r * summaryRowH + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, ry);
      ctx.lineTo(priceAxisX, ry);
      ctx.stroke();
    }

    // Bottom Time Labels Strip (real candles + subtle NY RTH / GLOBEX session markers + future right-space timestamps)
    const timeStripY = sumY0 + summaryRowsCount * summaryRowH;
    ctx.fillStyle = headerBg;
    ctx.fillRect(0, timeStripY, width, TIME_STRIP_H);
    const stepEvery = colW < 20 ? 8 : colW < 34 ? 4 : colW < 56 ? 2 : 1;
    ctx.font = '9.5px ui-monospace, SFMono-Regular, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const lastLoadedIdx = activeCandles.length - 1;
    const lastCandleT = activeCandles[lastLoadedIdx]?.t || vis[nCandles - 1]?.t || Date.now();
    const extraSlotsNeeded = Math.max(
      0,
      Math.ceil(visibleWindow.slotsCount - (nCandles - 1 + visibleWindow.firstBarSlot)) + 1,
    );
    ctx.save();
    ctx.beginPath();
    ctx.rect(candleLeft, timeStripY, Math.max(priceAxisX - candleLeft, 1), TIME_STRIP_H);
    ctx.clip();
    let prevIsRth: boolean | null = null;
    for (let idx = 0; idx < nCandles + extraSlotsNeeded; idx++) {
      const cx = candleLeft + (idx + visibleWindow.firstBarSlot) * colW;
      if (cx + colW < candleLeft || cx > priceAxisX) continue;
      if (idx < nCandles) {
        const c = vis[idx];
        const absIdx = visibleWindow.startIdx + idx;
        const isLive = !replayActive && panBars <= 0 && endTs === null && absIdx === lastLoadedIdx;
        const etMin = getEtParts(c.t).minutesFromMidnight;
        const isRth = etMin >= 9 * 60 + 30 && etMin < 16 * 60;
        const sessionFlip = prevIsRth !== null && prevIsRth !== isRth;
        prevIsRth = isRth;

        if (sessionFlip && !isLive) {
          ctx.fillStyle = isRth ? '#38bdf8' : '#a78bfa';
          ctx.font = 'bold 8.5px ui-monospace, SFMono-Regular, monospace';
          ctx.fillText(isRth ? 'NY RTH' : 'GLOBEX', cx + colW * 0.5, timeStripY + TIME_STRIP_H * 0.5);
          ctx.font = '9.5px ui-monospace, SFMono-Regular, monospace';
        } else if (absIdx % stepEvery === 0 || isLive) {
          ctx.fillStyle = isLive ? '#0284c7' : textMuted;
          ctx.fillText(
            isLive ? 'LIVE' : formatChartCandleTime(c.t, timeframe, activeTz, spansMultiDays && idx === 0),
            cx + colW * 0.5,
            timeStripY + TIME_STRIP_H * 0.5,
          );
        }
      } else {
        const futOffset = idx - (nCandles - 1) + (nCandles > 0 ? visibleWindow.startIdx + nCandles - 1 - lastLoadedIdx : 0);
        const absFutureIdx = visibleWindow.startIdx + idx;
        if (absFutureIdx % stepEvery === 0 && futOffset > 0) {
          const futTs = lastCandleT + futOffset * barStepMs;
          ctx.fillStyle = isLight ? 'rgba(100,116,139,0.72)' : 'rgba(100,116,139,0.65)';
          ctx.fillText(formatChartCandleTime(futTs, timeframe, activeTz, false), cx + colW * 0.5, timeStripY + TIME_STRIP_H * 0.5);
        }
      }
    }
    ctx.restore();

    // Column Dividers (clean single left price divider + right price axis divider)
    ctx.strokeStyle = borderCol;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padLeft + 0.5, 0);
    ctx.lineTo(padLeft + 0.5, sumY0);
    ctx.moveTo(0, padTop + 0.5);
    ctx.lineTo(width, padTop + 0.5);
    ctx.moveTo(priceAxisX + 0.5, 0);
    ctx.lineTo(priceAxisX + 0.5, height);
    ctx.stroke();

    // 10. Price-Axis Wall Flags (CW / PW / FLIP) + Live Spot Tag on Right Axis
    const refSpot =
      (!replayActive && panBars <= 0 && endTs === null && liveSpot > 0 ? liveSpot : activeCandles[activeCandles.length - 1]?.c) || 0;
    const spotY = refSpot > 0 && refSpot >= chartStats.minP && refSpot <= chartStats.maxP ? Math.round(priceToY(refSpot)) + 0.5 : null;

    if (showWallLines && (effectiveShowGex || effectiveShowDex)) {
      const wallFlags: Array<{ price: number | null; tag: string; bg: string; border: string; fg: string }> = [];
      const staticW = hasButterflySync ? liveGexContext.allStaticWalls : liveGexContext.staticWalls;
      const delayedW = hasButterflySync ? liveGexContext.allDelayedWalls : liveGexContext.delayedWalls;
      if (effectiveGexDaily) {
        const prefix = effectiveGex15m ? 'D ' : '';
        if (gexLevelFilter.showCw) {
          wallFlags.push({ price: staticW.cw, tag: `${prefix}CW`, bg: gexCallBg, border: gexCallLineCol, fg: gexCallTextCol });
        }
        if (gexLevelFilter.showPw) {
          wallFlags.push({ price: staticW.pw, tag: `${prefix}PW`, bg: gexPutBg, border: gexPutLineCol, fg: gexPutTextCol });
        }
        if (gexLevelFilter.showFlip) {
          wallFlags.push({ price: staticW.flip, tag: `${prefix}FLIP`, bg: gexFlipBg, border: gexNetFlipLineCol, fg: gexNetFlipTextCol });
        }
      }
      if (effectiveGex15m) {
        const prefix = effectiveGexDaily ? '15M ' : '';
        if (gexLevelFilter.showCw) {
          wallFlags.push({ price: delayedW.cw, tag: `${prefix}CW`, bg: gexCallBg, border: gexCallLineCol, fg: gexCallTextCol });
        }
        if (gexLevelFilter.showPw) {
          wallFlags.push({ price: delayedW.pw, tag: `${prefix}PW`, bg: gexPutBg, border: gexPutLineCol, fg: gexPutTextCol });
        }
        if (gexLevelFilter.showFlip) {
          wallFlags.push({ price: delayedW.flip, tag: `${prefix}FLIP`, bg: gexFlipBg, border: gexNetFlipLineCol, fg: gexNetFlipTextCol });
        }
      }
      // Strictly label only 3 levels on the price axis per butterfly: CW, PW, FLIP
      const drawnWallYs: number[] = spotY !== null ? [spotY] : [];
      for (const wf of wallFlags) {
        if (wf.price === null || !Number.isFinite(wf.price) || wf.price < chartStats.minP || wf.price > chartStats.maxP) continue;
        const wy = Math.round(priceToY(wf.price)) + 0.5;
        if (wy < padTop + 9 || wy > padTop + plotH - 9) continue;
        if (drawnWallYs.some((uy) => Math.abs(uy - wy) < 17)) continue;
        drawnWallYs.push(wy);

        ctx.save();
        // Crisp 6px tick notch right onto the price axis border
        ctx.strokeStyle = wf.border;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(priceAxisX - 6, wy);
        ctx.lineTo(priceAxisX + 2, wy);
        ctx.stroke();

        ctx.fillStyle = wf.bg;
        ctx.fillRect(priceAxisX + 2, wy - 8, priceAxisW - 4, 16);
        ctx.strokeStyle = wf.border;
        ctx.lineWidth = 1;
        ctx.strokeRect(priceAxisX + 2.5, wy - 7.5, priceAxisW - 5, 15);

        ctx.fillStyle = wf.fg;
        ctx.font = 'bold 8.5px ui-monospace, SFMono-Regular, monospace';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        const shortP = wf.price >= 1000 ? Math.round(wf.price).toString() : fmtAxisPrice(wf.price);
        ctx.fillText(`${wf.tag} ${shortP}`, priceAxisX + 4, wy);
        ctx.restore();
      }
    }

    if (spotY !== null) {
      const tagBg = !replayActive && endTs === null && panBars <= 0 ? '#0f172a' : '#6d28d9';
      ctx.fillStyle = tagBg;
      ctx.fillRect(priceAxisX + 2, spotY - 9, priceAxisW - 4, 18);
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 1;
      ctx.strokeRect(priceAxisX + 2.5, spotY - 8.5, priceAxisW - 5, 17);
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 10.5px ui-monospace, SFMono-Regular, monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(fmtAxisPrice(refSpot), priceAxisX + 6, spotY);
    }

    // Dedicated Lightweight Crosshair, Bar Countdown & Synced Overlay Painter (zero main-canvas repaint on 1s/cursor)
    const paintCrosshairOverlay = () => {
      const chCanvas = crosshairCanvasRef.current;
      if (!chCanvas) return;
      if (chCanvas.width !== Math.floor(width * dpr) || chCanvas.height !== Math.floor(height * dpr)) {
        chCanvas.width = Math.floor(width * dpr);
        chCanvas.height = Math.floor(height * dpr);
      }
      const chCtx = chCanvas.getContext('2d');
      if (!chCtx) return;
      chCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      chCtx.clearRect(0, 0, width, height);

      // #9 Time-to-bar-close countdown badge painted strictly on overlay layer every 1s
      if (spotY !== null && styleCfg.showCountdown && !replayActive && endTs === null && barStepMs >= 5000) {
        const lastBarT = activeCandles[activeCandles.length - 1]?.t;
        if (lastBarT) {
          const closeT = lastBarT + barStepMs;
          const remSec = Math.max(0, Math.ceil((closeT - Date.now()) / 1000));
          const mm = Math.floor(remSec / 60);
          const ss = remSec % 60;
          const cdTxt = mm >= 60
            ? `${Math.floor(mm / 60)}:${String(mm % 60).padStart(2, '0')}:${String(ss).padStart(2, '0')}`
            : `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
          const cdY = Math.min(padTop + plotH - 15, spotY + 11);
          chCtx.fillStyle = '#111827';
          chCtx.fillRect(priceAxisX + 2, cdY, priceAxisW - 4, 13);
          chCtx.strokeStyle = 'rgba(56, 189, 248, 0.45)';
          chCtx.lineWidth = 0.8;
          chCtx.strokeRect(priceAxisX + 2.5, cdY + 0.5, priceAxisW - 5, 12);
          chCtx.fillStyle = '#38bdf8';
          chCtx.font = 'bold 9px ui-monospace, SFMono-Regular, monospace';
          chCtx.textAlign = 'left';
          chCtx.textBaseline = 'middle';
          chCtx.fillText(cdTxt, priceAxisX + 6, cdY + 6.5);
        }
      }

      const {
        syncHoverTs: curSyncTs,
        syncHoverPrice: curSyncPrice,
        highlightedDomPrice: curDomPrice,
      } = syncOverlayPropsRef.current;

      // 10b. Synchronized DOM Hover Price Line
      if (
        curDomPrice !== null &&
        curDomPrice !== undefined &&
        curDomPrice >= chartStats.minP &&
        curDomPrice <= chartStats.maxP
      ) {
        const yDom = Math.round(priceToY(curDomPrice)) + 0.5;
        chCtx.save();
        chCtx.setLineDash([4, 3]);
        chCtx.strokeStyle = '#38bdf8';
        chCtx.lineWidth = 1.25;
        chCtx.beginPath();
        chCtx.moveTo(padLeft, yDom);
        chCtx.lineTo(rayRightX, yDom);
        chCtx.stroke();
        chCtx.restore();

        chCtx.fillStyle = '#0284c7';
        chCtx.fillRect(priceAxisX + 2, yDom - 9, priceAxisW - 4, 18);
        chCtx.fillStyle = '#ffffff';
        chCtx.font = 'bold 10px ui-monospace, SFMono-Regular, monospace';
        chCtx.textAlign = 'left';
        chCtx.textBaseline = 'middle';
        chCtx.fillText(fmtAxisPrice(curDomPrice), priceAxisX + 6, yDom);
      }

      // 11. Multi-Pane Synced Crosshair (vertical time cursor + horizontal price cursor)
      if (curSyncTs !== null && curSyncTs !== undefined && vis.length > 0) {
        const minVisT = vis[0].t - barStepMs;
        const maxVisT = vis[vis.length - 1].t + barStepMs;
        if (curSyncTs >= minVisT && curSyncTs <= maxVisT) {
          const sx = Math.round(tsToX(curSyncTs)) + 0.5;
          if (sx >= padLeft && sx <= priceAxisX) {
            chCtx.save();
            chCtx.setLineDash([4, 3]);
            chCtx.strokeStyle = 'rgba(56, 189, 248, 0.72)';
            chCtx.lineWidth = 1.2;
            chCtx.beginPath();
            chCtx.moveTo(sx, padTop);
            chCtx.lineTo(sx, padTop + plotH + cvdPaneH + rsiPaneH + overlaySubPaneH);
            chCtx.stroke();
            chCtx.restore();
          }
        }
      }
      if (
        curSyncPrice !== null &&
        curSyncPrice !== undefined &&
        curSyncPrice >= chartStats.minP &&
        curSyncPrice <= chartStats.maxP
      ) {
        const sy = Math.round(priceToY(curSyncPrice)) + 0.5;
        if (sy >= padTop && sy <= padTop + plotH) {
          chCtx.save();
          chCtx.setLineDash([4, 3]);
          chCtx.strokeStyle = 'rgba(56, 189, 248, 0.68)';
          chCtx.lineWidth = 1.1;
          chCtx.beginPath();
          chCtx.moveTo(padLeft, sy);
          chCtx.lineTo(priceAxisX, sy);
          chCtx.stroke();
          chCtx.restore();
        }
      }

      // 12. Interactive Crosshair
      const ptr = pointerPosRef.current;
      if (ptr && ptr.x >= padLeft && ptr.x <= width && ptr.y >= padTop && ptr.y <= padTop + plotH) {
        chCtx.save();
        chCtx.setLineDash([3, 3]);
        chCtx.strokeStyle = isLight ? 'rgba(15, 23, 42, 0.4)' : 'rgba(148, 163, 184, 0.55)';
        chCtx.beginPath();
        if (ptr.x <= priceAxisX) {
          chCtx.moveTo(ptr.x, padTop);
          chCtx.lineTo(ptr.x, padTop + plotH + cvdPaneH + rsiPaneH + overlaySubPaneH);
        }
        chCtx.moveTo(0, ptr.y);
        chCtx.lineTo(width, ptr.y);
        chCtx.stroke();
        chCtx.restore();

        const pHover = yToPrice(ptr.y);
        if (ptr.snapped) {
          chCtx.save();
          chCtx.strokeStyle = '#38bdf8';
          chCtx.lineWidth = 1.6;
          chCtx.beginPath();
          chCtx.arc(ptr.x, ptr.y, 4.5, 0, Math.PI * 2);
          chCtx.stroke();
          chCtx.restore();
        }
        chCtx.fillStyle = ptr.snapped ? '#0284c7' : '#334155';
        chCtx.fillRect(priceAxisX + 2, ptr.y - 9, priceAxisW - 4, 18);
        chCtx.fillStyle = '#ffffff';
        chCtx.font = '10.5px ui-monospace, SFMono-Regular, monospace';
        chCtx.textAlign = 'left';
        chCtx.textBaseline = 'middle';
        chCtx.fillText(fmtAxisPrice(pHover), priceAxisX + 6, ptr.y);
      }
    };

    paintCrosshairOverlayRef.current = paintCrosshairOverlay;
    paintCrosshairOverlay();
    };

    drawMainChartRef.current = drawMainFrame;
    drawMainFrame();
  }, [
    symbol,
    candles,
    activeCandles,
    replayActive,
    replayGexSnap,
    chartTheme,
    candleColorway,
    minCellVol,
    visibleWindow.slice,
    visibleWindow.summarySlice,
    visibleWindow.firstBarSlot,
    visibleWindow.leftEdgeIndex,
    visibleWindow.rsiSlice,
    chartStats,
    sideProfiles,
    vpSourceInfo,
    fixedVpRange,
    draftVpRange,
    hoveredVpEdge,
    vpVaPct,
    showLeftVp,
    showCvdPane,
    bubblesCfg,
    timeframe,
    activeTz,
    panBars,
    endTs,
    liveSpot,
    unavailableReason,
    showGexDeltaCol,
    showDomCol,
    domCfg,
    effectiveDomActive,
    showTpoCol,
    domRedrawTick,
    depthFrames,
    overlaySeries,
    sessionLevelsCfg,
    computedSessionLevels,
    showGexLevelLines,
    showWallLines,
    activeButterflyPair,
    chartButterflyGrid,
    hasButterflySync,
    wingHover?.cloudId,
    wingHover?.strikeKey,
    showGexZones,
    showDexZones,
    showGex15mWalls,
    showGexDailyWalls,
    gexDisplayMode,
    gexLevelFilter,
    gexHistoricDays,
    vaultHistoryDays,
    gexFramesVersion,
    gexStabCfg,
    showDex15mWalls,
    showDexDailyWalls,
    gexVisible,
    effectiveShowFootprint,
    exactTicksOnly,
    effectiveShowGex,
    effectiveShowDex,
    effectiveGexDaily,
    effectiveGex15m,
    effectiveDexDaily,
    effectiveDex15m,
    vwapCfg,
    hvnCfg,
    anchoredVpCfg,
    compositeVpCfg,
    simpleTpoCfg,
    deltaFlipCfg,
    poorHlCfg,
    orbCfg,
    gexTrailCfg,
    styleCfg,
    computedVwap,
    computedHvnZones,
    computedAnchoredVp,
    computedDeltaFlips,
    computedAutoAvwaps,
    computedDevelopingVa,
    computedCompositeVp,
    computedPoorHl,
    computedOrbBoxes,
    computedSimpleTpo,
    vpSnapshots,
    pinnedGammaStrikes,
    intradayGexMigration,
    cvdVisible,
    rsiCfg,
    gexKeyLevels,
    priceLines,
    effectivePositionZones,
    hoveredPriceLineId,
    draggingLineOverride,
    canvasTotalH,
    zoomBoost,
    liveGexContext,
    activeGexFeedMode,
    baseDrawSym,
    effectiveTradeMarkers,
    drawings,
    draftDrawing,
    selectedDrawingId,
    magnetEnabled,
    containerWidth,
    barStepMs,
    getLayout,
    makeCoordHelpers,
    autoFitY,
    yCenterOverride,
    ySpanOverride,
    candleLimit,
    cumulativeSeries,
    fullIndicators,
    marketOpen,
  ]);

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0 && e.button !== 1) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const layout = getLayout(rect.width);
    const plotH = Math.max(180, canvasTotalH - layout.padTop - layout.footerH - layout.cvdPaneH - layout.rsiPaneH - layout.overlaySubPaneH);
    const stats = chartStatsRef.current;
    const ySpan = Math.max(stats.maxP - stats.minP, 1e-6);
    const yCenter = 0.5 * (stats.maxP + stats.minP);

    if (
      (x <= LEFT_PRICE_W || (x >= layout.priceAxisX && x <= layout.priceAxisX + layout.priceAxisW)) &&
      y >= layout.padTop &&
      y <= layout.padTop + plotH
    ) {
      dragStateRef.current = {
        mode: 'scale_y',
        startX: x,
        startY: y,
        startPanBars: panBarsRef.current,
        startYCenter: yCenter,
        startYSpan: ySpan,
        plotW: layout.plotW,
        plotH,
        moved: false,
      };
      setIsDragging(true);
      canvas.setPointerCapture(e.pointerId);
      return;
    }

    if (x < layout.padLeft || x >= layout.priceAxisX || y < layout.padTop || y > layout.padTop + plotH) return;

    if (e.button === 1) {
      e.preventDefault();
      dragStateRef.current = {
        mode: 'pan_plot',
        startX: x,
        startY: y,
        startPanBars: panBarsRef.current,
        startYCenter: yCenter,
        startYSpan: ySpan,
        plotW: layout.candleW,
        plotH,
        moved: false,
        dragLine: null,
      };
      setIsDragging(true);
      canvas.setPointerCapture(e.pointerId);
      return;
    }

    const { priceToY, tsToX, xToTs, colW } = makeCoordHelpers(layout, plotH);
    if (replayPickMode && activeTool === 'pan' && candles.length > 0) {
      const rawIdx = Math.floor((Math.min(x, layout.candleRight - 1) - layout.candleLeft) / Math.max(colW, 1) - visibleWindow.firstBarSlot);
      const absIdx = Math.max(1, Math.min(candles.length - 1, visibleWindow.startIdx + rawIdx));
      setReplayBarIdx(absIdx);
      setReplayActive(true);
      setReplayPlaying(false);
      setReplayPickMode(false);
      return;
    }
    const snapPt = applyMagnetSnap(x, y, layout, plotH, e.shiftKey);
    const clickTs = snapPt.ts;
    const clickPrice = snapPt.price;

    // Priority 0: Fixed Range VP Left/Right vertical edge resize handle in pan mode
    if (activeTool === 'pan' && fixedVpRange && showLeftVp) {
      const rx0 = Math.max(layout.candleLeft, Math.min(layout.candleRight, tsToX(Math.min(fixedVpRange.t1, fixedVpRange.t2)) - colW * 0.5));
      const rx1 = Math.max(layout.candleLeft, Math.min(layout.candleRight, tsToX(Math.max(fixedVpRange.t1, fixedVpRange.t2)) + colW * 0.5));
      if (Math.abs(x - rx0) <= 8) {
        setSelectedObject({ kind: 'vp_range' });
        dragStateRef.current = {
          mode: 'drag_vp_left',
          startX: x,
          startY: y,
          startPanBars: panBarsRef.current,
          startYCenter: yCenter,
          startYSpan: ySpan,
          plotW: layout.plotW,
          plotH,
          moved: false,
          startVpRange: {
            t1: Math.min(fixedVpRange.t1, fixedVpRange.t2),
            t2: Math.max(fixedVpRange.t1, fixedVpRange.t2),
          },
        };
        setIsDragging(true);
        canvas.setPointerCapture(e.pointerId);
        return;
      }
      if (Math.abs(x - rx1) <= 8) {
        setSelectedObject({ kind: 'vp_range' });
        dragStateRef.current = {
          mode: 'drag_vp_right',
          startX: x,
          startY: y,
          startPanBars: panBarsRef.current,
          startYCenter: yCenter,
          startYSpan: ySpan,
          plotW: layout.plotW,
          plotH,
          moved: false,
          startVpRange: {
            t1: Math.min(fixedVpRange.t1, fixedVpRange.t2),
            t2: Math.max(fixedVpRange.t1, fixedVpRange.t2),
          },
        };
        setIsDragging(true);
        canvas.setPointerCapture(e.pointerId);
        return;
      }
    }

    // Priority 1: Check draggable TP/SL/Limit lines on the plot
    if (activeTool === 'pan' && priceLines.length > 0) {
      for (const pl of priceLines) {
        if (!pl.draggable) continue;
        const ly = priceToY(pl.price);
        if (Math.abs(y - ly) <= 9) {
          const lineId = pl.id || `${pl.label}-${pl.price}`;
          dragStateRef.current = {
            mode: 'drag_price_line',
            startX: x,
            startY: y,
            startPanBars: panBarsRef.current,
            startYCenter: yCenter,
            startYSpan: ySpan,
            plotW: layout.plotW,
            plotH,
            moved: false,
            dragLine: pl,
          };
          setDraggingLineOverride({ id: lineId, price: pl.price });
          setIsDragging(true);
          canvas.setPointerCapture(e.pointerId);
          return;
        }
      }
    }

    // Priority 1b: Interactive drag handles on Long / Short Position & selected Drawings in pan mode
    if (activeTool === 'pan') {
      const selDrwObj = selectedDrawingId ? drawings.find((d) => d.id === selectedDrawingId) : undefined;
      if (selDrwObj && selDrwObj.type !== 'long_pos' && selDrwObj.type !== 'short_pos') {
        let selMode: typeof dragStateRef.current.mode = 'none';
        if (selDrwObj.type === 'hline') {
          if (Math.abs(y - priceToY(selDrwObj.p1)) <= 8) {
            selMode = 'drag_drw_p1';
          }
        } else if (selDrwObj.type === 'avwap') {
          if (Math.hypot(x - tsToX(selDrwObj.t1), y - priceToY(selDrwObj.p1)) <= 12) {
            selMode = 'drag_drw_p1';
          }
        } else if (selDrwObj.t2 !== undefined && selDrwObj.p2 !== undefined) {
          const sx1 = tsToX(selDrwObj.t1);
          const sy1 = priceToY(selDrwObj.p1);
          const sx2 = tsToX(selDrwObj.t2);
          const sy2 = priceToY(selDrwObj.p2);
          if (Math.hypot(x - sx1, y - sy1) <= 10) {
            selMode = 'drag_drw_p1';
          } else if (Math.hypot(x - sx2, y - sy2) <= 10) {
            selMode = 'drag_drw_p2';
          } else if (selDrwObj.type === 'trendline') {
            if (distPointToSegment(x, y, sx1, sy1, sx2, sy2) <= 8) selMode = 'drag_drw_move';
          } else if (selDrwObj.type === 'rect' || selDrwObj.type === 'measure' || selDrwObj.type === 'date_price_range') {
            if (
              x >= Math.min(sx1, sx2) - 5 &&
              x <= Math.max(sx1, sx2) + 5 &&
              y >= Math.min(sy1, sy2) - 5 &&
              y <= Math.max(sy1, sy2) + 5
            ) {
              selMode = 'drag_drw_move';
            }
          } else if (selDrwObj.type === 'fib') {
            const xMin = Math.min(sx1, sx2);
            const xMax = Math.max(xMin + 96, Math.max(sx1, sx2));
            if (x >= xMin - 6 && x <= xMax + 6) {
              const ratios = selDrwObj.showExtensions ? [...FIB_LEVELS, ...FIB_EXTENSION_LEVELS] : FIB_LEVELS;
              for (const ratio of ratios) {
                const fy = priceToY(selDrwObj.p2 + (selDrwObj.p1 - selDrwObj.p2) * ratio);
                if (Math.abs(y - fy) <= 6) {
                  selMode = 'drag_drw_move';
                  break;
                }
              }
            }
          }
        }
        if (selMode !== 'none') {
          dragStateRef.current = {
            mode: selMode,
            startX: x,
            startY: y,
            startPanBars: panBarsRef.current,
            startYCenter: yCenter,
            startYSpan: ySpan,
            plotW: layout.plotW,
            plotH,
            moved: false,
            dragDrwId: selDrwObj.id,
            startDrw: { ...selDrwObj },
          };
          setIsDragging(true);
          canvas.setPointerCapture(e.pointerId);
          return;
        }
      }

      const posDrawings = drawings.filter((d) => (d.type === 'long_pos' || d.type === 'short_pos') && d.t2 !== undefined && d.p2 !== undefined && d.p3 !== undefined);
      // Prefer currently selected position first, then top-most
      const orderedPos = [...posDrawings].sort((a, b) => (a.id === selectedDrawingId ? -1 : b.id === selectedDrawingId ? 1 : 0));
      for (const drw of orderedPos) {
        const x1 = tsToX(drw.t1);
        const x2 = Math.max(x1 + 36, tsToX(drw.t2!));
        const midX = x1 + (x2 - x1) * 0.5;
        const yEntry = priceToY(drw.p1);
        const yTp = priceToY(drw.p2!);
        const ySl = priceToY(drw.p3!);

        let dragMode: typeof dragStateRef.current.mode = 'none';
        if (Math.hypot(x - midX, y - yTp) <= 10 || (x >= x1 && x <= x2 && Math.abs(y - yTp) <= 5)) {
          dragMode = 'drag_drw_tp';
        } else if (Math.hypot(x - midX, y - ySl) <= 10 || (x >= x1 && x <= x2 && Math.abs(y - ySl) <= 5)) {
          dragMode = 'drag_drw_sl';
        } else if (Math.hypot(x - x2, y - yEntry) <= 10 || (Math.abs(x - x2) <= 6 && y >= Math.min(yTp, ySl) && y <= Math.max(yTp, ySl))) {
          dragMode = 'drag_drw_width';
        } else if (Math.hypot(x - x1, y - yEntry) <= 10) {
          dragMode = 'drag_drw_entry';
        } else if (x >= x1 && x <= x2 && Math.abs(y - yEntry) <= 6) {
          dragMode = 'drag_drw_entry';
        } else if (drw.id === selectedDrawingId && x >= x1 && x <= x2 && y >= Math.min(yTp, ySl) && y <= Math.max(yTp, ySl)) {
          dragMode = 'drag_drw_move';
        }

        if (dragMode !== 'none') {
          setSelectedObject({ kind: 'drawing', id: drw.id });
          dragStateRef.current = {
            mode: dragMode,
            startX: x,
            startY: y,
            startPanBars: panBarsRef.current,
            startYCenter: yCenter,
            startYSpan: ySpan,
            plotW: layout.plotW,
            plotH,
            moved: false,
            dragDrwId: drw.id,
            startDrw: { ...drw },
          };
          setIsDragging(true);
          canvas.setPointerCapture(e.pointerId);
          return;
        }
      }
    }

    if (activeTool === 'vp_range') {
      setShowLeftVp(true);
      if (!draftVpRange) {
        setDraftVpRange({ t1: clickTs, t2: clickTs });
      } else {
        setFixedVpRange({
          t1: Math.min(draftVpRange.t1, clickTs),
          t2: Math.max(draftVpRange.t1, clickTs),
        });
        setDraftVpRange(null);
        setSelectedObject({ kind: 'vp_range' });
        setActiveTool('pan');
      }
      return;
    }

    if (activeTool !== 'pan') {
      if (activeTool === 'long_pos' || activeTool === 'short_pos') {
        const spanP = Math.max(stats.maxP - stats.minP, 1e-4);
        const rawBase = stats.baseStep || 0.25;
        const step = Math.max(rawBase >= 10 ? 0.5 : rawBase >= 2 ? 0.25 : rawBase, 1e-4);
        const snapP = (v: number) => Number((Math.round(v / step) * step).toFixed(step >= 0.1 ? 2 : 4));
        const entryP = snapPt.snapped ? clickPrice : snapP(clickPrice);
        const slDist = Math.max(step * 4, snapP(spanP * 0.11));
        const tpDist = Number((slDist * 2).toFixed(step >= 0.1 ? 2 : 4));
        const p2 = activeTool === 'long_pos' ? snapP(entryP + tpDist) : snapP(entryP - tpDist);
        const p3 = activeTool === 'long_pos' ? snapP(entryP - slDist) : snapP(entryP + slDist);
        const x1Px = tsToX(clickTs);
        const targetX2Px = Math.max(x1Px + 88, Math.min(layout.candleRight - 16, x1Px + visibleWindow.slotsCount * 0.22 * colW));
        const t2 = Math.max(clickTs + barStepMs * 2, xToTs(targetX2Px));
        const created: ChartDrawing = {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          type: activeTool,
          t1: clickTs,
          p1: entryP,
          t2,
          p2,
          p3,
          color: activeTool === 'long_pos' ? '#10b981' : '#f43f5e',
        };
        setDrawings((prev) => [...prev, created]);
        setSelectedObject({ kind: 'drawing', id: created.id });
        setActiveTool('pan');
        return;
      }

      if (activeTool === 'hline' || activeTool === 'avwap') {
        const created: ChartDrawing = {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          type: activeTool,
          t1: clickTs,
          p1: clickPrice,
          color: drawColor,
        };
        setDrawings((prev) => [...prev, created]);
        setSelectedObject({ kind: 'drawing', id: created.id });
        setActiveTool('pan');
        return;
      }

      if (!draftDrawing) {
        setDraftDrawing({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          type: activeTool,
          t1: clickTs,
          p1: clickPrice,
          t2: clickTs,
          p2: clickPrice,
          color: drawColor,
        });
      } else {
        const finalized: ChartDrawing = { ...draftDrawing, t2: clickTs, p2: clickPrice };
        setDrawings((prev) => [...prev, finalized]);
        setDraftDrawing(null);
        if (activeTool !== 'measure') {
          setSelectedObject({ kind: 'drawing', id: finalized.id });
          setActiveTool('pan');
        }
      }
      return;
    }

    const hitTestDrawingAt = (hx: number, hy: number): string | null => {
      for (let i = drawings.length - 1; i >= 0; i--) {
        const drw = drawings[i];
        if (drw.type === 'hline' && Math.abs(hy - priceToY(drw.p1)) <= 6) {
          return drw.id;
        } else if (drw.type === 'avwap') {
          if (Math.hypot(hx - tsToX(drw.t1), hy - priceToY(drw.p1)) <= 11) {
            return drw.id;
          }
          let cumV = 0;
          let cumPV = 0;
          let prevPt: { x: number; y: number } | null = null;
          for (const bar of activeCandles) {
            if (bar.t < drw.t1) continue;
            const tp = (bar.h + bar.l + bar.c) / 3;
            const vol = Math.max(bar.v, 1);
            cumV += vol;
            cumPV += tp * vol;
            const curPt = { x: tsToX(bar.t), y: priceToY(cumPV / cumV) };
            if (prevPt && distPointToSegment(hx, hy, prevPt.x, prevPt.y, curPt.x, curPt.y) <= 8) {
              return drw.id;
            }
            prevPt = curPt;
          }
        } else if (drw.type === 'trendline' && drw.t2 !== undefined && drw.p2 !== undefined) {
          if (distPointToSegment(hx, hy, tsToX(drw.t1), priceToY(drw.p1), tsToX(drw.t2), priceToY(drw.p2)) <= 7) {
            return drw.id;
          }
        } else if ((drw.type === 'rect' || drw.type === 'measure' || drw.type === 'date_price_range') && drw.t2 !== undefined && drw.p2 !== undefined) {
          const rx1 = tsToX(drw.t1);
          const ry1 = priceToY(drw.p1);
          const rx2 = tsToX(drw.t2);
          const ry2 = priceToY(drw.p2);
          if (hx >= Math.min(rx1, rx2) - 5 && hx <= Math.max(rx1, rx2) + 5 && hy >= Math.min(ry1, ry2) - 5 && hy <= Math.max(ry1, ry2) + 5) {
            return drw.id;
          }
        } else if ((drw.type === 'long_pos' || drw.type === 'short_pos') && drw.t2 !== undefined && drw.p2 !== undefined && drw.p3 !== undefined) {
          const x1 = tsToX(drw.t1);
          const x2 = Math.max(x1 + 36, tsToX(drw.t2));
          const yLo = Math.min(priceToY(drw.p2), priceToY(drw.p3));
          const yHi = Math.max(priceToY(drw.p2), priceToY(drw.p3));
          if (hx >= x1 - 6 && hx <= x2 + 6 && hy >= yLo - 6 && hy <= yHi + 6) {
            return drw.id;
          }
        } else if (drw.type === 'fib' && drw.t2 !== undefined && drw.p2 !== undefined) {
          const fx1 = tsToX(drw.t1);
          const fx2 = tsToX(drw.t2);
          const xMin = Math.min(fx1, fx2);
          const xMax = Math.max(xMin + 96, Math.max(fx1, fx2));
          if (hx >= xMin - 6 && hx <= xMax + 6) {
            const ratios = drw.showExtensions ? [...FIB_LEVELS, ...FIB_EXTENSION_LEVELS] : FIB_LEVELS;
            for (const ratio of ratios) {
              const fy = priceToY(drw.p2 + (drw.p1 - drw.p2) * ratio);
              if (Math.abs(hy - fy) <= 6) {
                return drw.id;
              }
            }
          }
        }
      }
      return null;
    };
    const hitId = hitTestDrawingAt(x, y);
    if (hitId) {
      setSelectedObject({ kind: 'drawing', id: hitId });
    } else if (fixedVpRange && showLeftVp) {
      const rx0 = Math.max(layout.candleLeft, Math.min(layout.candleRight - 14, tsToX(Math.min(fixedVpRange.t1, fixedVpRange.t2)) - colW * 0.5));
      const rx1 = Math.max(rx0 + 14, Math.min(layout.candleRight, tsToX(Math.max(fixedVpRange.t1, fixedVpRange.t2)) + colW * 0.5));
      if (x >= rx0 && x <= rx1 && y >= layout.padTop && y <= layout.padTop + 26) {
        setSelectedObject({ kind: 'vp_range' });
      } else {
        setSelectedObject(null);
      }
    } else {
      setSelectedObject(null);
    }

    dragStateRef.current = {
      mode: 'pan_plot',
      startX: x,
      startY: y,
      startPanBars: panBarsRef.current,
      startYCenter: yCenter,
      startYSpan: ySpan,
      plotW: layout.candleW,
      plotH,
      moved: false,
      dragLine: null,
    };
    setIsDragging(true);
    canvas.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const ds = dragStateRef.current;

    // Fast path: 60fps rAF-batched chart pan & Y-scale without magnet scanning or React HUD churn
    if (ds.mode === 'pan_plot') {
      const dx = x - ds.startX;
      const dy = y - ds.startY;
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) ds.moved = true;

      pointerPosRef.current = { x, y, snapped: false };
      paintCrosshairOverlayRef.current();

      const slotsCount = Math.max(1, Math.min(candlesLenRef.current || 1, candleLimitRef.current));
      const colW = ds.plotW / slotsCount;
      const deltaBars = dx / Math.max(colW, 3);
      const minPan = -Math.max(12, Math.round(slotsCount * 0.9));
      const maxPan = Math.max(0, candlesLenRef.current - slotsCount);
      const nextPan = Math.min(Math.max(ds.startPanBars + deltaBars, minPan), maxPan);
      const adjustY = !autoFitYRef.current || Math.abs(dy) > 4;
      const pricePerPx = ds.startYSpan / Math.max(ds.plotH, 1);

      pendingDragRef.current = adjustY
        ? {
            panBars: nextPan,
            autoFitY: false,
            yCenter: ds.startYCenter + dy * pricePerPx,
            ySpan: ds.startYSpan,
          }
        : { panBars: nextPan };

      if (dragRafRef.current === null) {
        dragRafRef.current = requestAnimationFrame(() => {
          dragRafRef.current = null;
          const p = pendingDragRef.current;
          pendingDragRef.current = null;
          if (!p) return;
          const merged = { ...(liveDragViewportRef.current || {}), ...p };
          liveDragViewportRef.current = merged;
          lastDragCommitRef.current = merged;
          drawMainChartRef.current();
        });
      }
      return;
    }

    if (ds.mode === 'scale_y') {
      const dy = y - ds.startY;
      if (Math.abs(dy) > 2) ds.moved = true;
      pointerPosRef.current = { x, y, snapped: false };
      paintCrosshairOverlayRef.current();

      const factor = Math.exp(dy * 0.006);
      pendingDragRef.current = {
        autoFitY: false,
        yCenter: ds.startYCenter,
        ySpan: Math.max(ds.startYSpan * factor, ds.startYCenter * 0.0004),
      };
      if (dragRafRef.current === null) {
        dragRafRef.current = requestAnimationFrame(() => {
          dragRafRef.current = null;
          const p = pendingDragRef.current;
          pendingDragRef.current = null;
          if (!p) return;
          const merged = { ...(liveDragViewportRef.current || {}), ...p };
          liveDragViewportRef.current = merged;
          lastDragCommitRef.current = merged;
          drawMainChartRef.current();
        });
      }
      return;
    }

    const layout = getLayout(rect.width);
    const plotH = Math.max(180, canvasTotalH - layout.padTop - layout.footerH - layout.cvdPaneH - layout.rsiPaneH - layout.overlaySubPaneH);
    const snapPt = applyMagnetSnap(x, y, layout, plotH, e.shiftKey);
    pointerPosRef.current = {
      x: snapPt.snapped ? snapPt.x : x,
      y: snapPt.snapped ? snapPt.y : y,
      snapped: snapPt.snapped,
    };
    paintCrosshairOverlayRef.current();

    if ((ds.mode === 'drag_vp_left' || ds.mode === 'drag_vp_right') && ds.startVpRange) {
      const nextTs = snapPt.ts;
      const { t1, t2 } = ds.startVpRange;
      if (ds.mode === 'drag_vp_left') {
        setFixedVpRange({ t1: Math.min(nextTs, t2 - barStepMs), t2 });
      } else {
        setFixedVpRange({ t1, t2: Math.max(nextTs, t1 + barStepMs) });
      }
      return;
    }

    if (ds.mode === 'drag_price_line' && ds.dragLine) {
      const { yToPrice } = makeCoordHelpers(layout, plotH);
      const rawP = yToPrice(Math.min(Math.max(y, layout.padTop), layout.padTop + plotH));
      const snapStep = rawP >= 1000 ? 0.25 : rawP >= 10 ? 0.05 : 0.005;
      const snapped = Number((Math.round(rawP / snapStep) * snapStep).toFixed(rawP >= 10 ? 2 : 4));
      const lineId = ds.dragLine.id || `${ds.dragLine.label}-${ds.dragLine.price}`;
      setDraggingLineOverride({ id: lineId, price: snapped });
      onPriceLineChangeRef.current?.(ds.dragLine, snapped);
      return;
    }

    if (
      (ds.mode === 'drag_drw_tp' ||
        ds.mode === 'drag_drw_sl' ||
        ds.mode === 'drag_drw_entry' ||
        ds.mode === 'drag_drw_width' ||
        ds.mode === 'drag_drw_p1' ||
        ds.mode === 'drag_drw_p2' ||
        ds.mode === 'drag_drw_move') &&
      ds.dragDrwId &&
      ds.startDrw
    ) {
      const { tsToX, yToPrice, xToTs } = makeCoordHelpers(layout, plotH);
      const st = ds.startDrw;
      const isLongPos = st.type === 'long_pos';
      const rawBase = chartStatsRef.current.baseStep || 0.25;
      const step = Math.max(rawBase >= 10 ? 0.5 : rawBase >= 2 ? 0.25 : rawBase, 1e-4);
      const snapP = (v: number) => Number((Math.round(v / step) * step).toFixed(step >= 0.1 ? 2 : 4));
      const clampedY = Math.min(Math.max(y, layout.padTop), layout.padTop + plotH);
      const targetP = snapPt.snapped ? snapPt.price : snapP(yToPrice(clampedY));
      const targetTs = snapPt.snapped ? snapPt.ts : xToTs(x);
      const dx = x - ds.startX;
      const rawDp = yToPrice(clampedY) - yToPrice(ds.startY);
      const exactDp = snapP(st.p1 + rawDp) - st.p1;

      setDrawings((prev) =>
        prev.map((d) => {
          if (d.id !== ds.dragDrwId) return d;
          if (ds.mode === 'drag_drw_tp') {
            const p2 = isLongPos ? Math.max(d.p1 + step, targetP) : Math.min(d.p1 - step, targetP);
            return { ...d, p2 };
          }
          if (ds.mode === 'drag_drw_sl') {
            const p3 = isLongPos ? Math.min(d.p1 - step, targetP) : Math.max(d.p1 + step, targetP);
            return { ...d, p3 };
          }
          if (ds.mode === 'drag_drw_entry') {
            const tpVal = st.p2 ?? st.p1;
            const slVal = st.p3 ?? st.p1;
            const p1 = isLongPos
              ? Math.max(slVal + step, Math.min(tpVal - step, targetP))
              : Math.max(tpVal + step, Math.min(slVal - step, targetP));
            return { ...d, p1 };
          }
          if (ds.mode === 'drag_drw_width') {
            const minX2 = tsToX(d.t1) + 40;
            return { ...d, t2: Math.max(d.t1 + barStepMs, xToTs(Math.max(minX2, x))) };
          }
          if (ds.mode === 'drag_drw_p1') {
            return { ...d, t1: targetTs, p1: targetP };
          }
          if (ds.mode === 'drag_drw_p2') {
            return { ...d, t2: targetTs, p2: targetP };
          }
          // drag_drw_move
          const nextT1 = xToTs(tsToX(st.t1) + dx);
          const nextT2 = st.t2 !== undefined ? xToTs(tsToX(st.t2) + dx) : st.t2;
          return {
            ...d,
            t1: nextT1,
            t2: nextT2,
            p1: Number((st.p1 + exactDp).toFixed(4)),
            p2: st.p2 !== undefined ? Number((st.p2 + exactDp).toFixed(4)) : st.p2,
            p3: st.p3 !== undefined ? Number((st.p3 + exactDp).toFixed(4)) : st.p3,
          };
        }),
      );
      return;
    }

    // Hover detection for Fixed VP left/right resize handles
    if (activeTool === 'pan' && fixedVpRange && showLeftVp && x >= layout.padLeft && x < layout.priceAxisX && y >= layout.padTop && y <= layout.padTop + plotH) {
      const { tsToX, colW } = makeCoordHelpers(layout, plotH);
      const rx0 = Math.max(layout.candleLeft, Math.min(layout.candleRight, tsToX(Math.min(fixedVpRange.t1, fixedVpRange.t2)) - colW * 0.5));
      const rx1 = Math.max(layout.candleLeft, Math.min(layout.candleRight, tsToX(Math.max(fixedVpRange.t1, fixedVpRange.t2)) + colW * 0.5));
      const edge: 'left' | 'right' | null = Math.abs(x - rx0) <= 8 ? 'left' : Math.abs(x - rx1) <= 8 ? 'right' : null;
      if (edge !== hoveredVpEdge) setHoveredVpEdge(edge);
    } else if (hoveredVpEdge !== null) {
      setHoveredVpEdge(null);
    }

    // Hover detection for draggable TP/SL/Limit lines
    if (activeTool === 'pan' && priceLines.length > 0 && x >= layout.padLeft && x < layout.priceAxisX && y >= layout.padTop && y <= layout.padTop + plotH) {
      const { priceToY } = makeCoordHelpers(layout, plotH);
      let nearId: string | null = null;
      for (const pl of priceLines) {
        if (!pl.draggable) continue;
        if (Math.abs(y - priceToY(pl.price)) <= 8) {
          nearId = pl.id || `${pl.label}-${pl.price}`;
          break;
        }
      }
      if (nearId !== hoveredPriceLineId) setHoveredPriceLineId(nearId);
    } else if (hoveredPriceLineId !== null) {
      setHoveredPriceLineId(null);
    }

    // Hover detection for Long/Short Position handles & selected drawings
    if (activeTool === 'pan' && x >= layout.padLeft && x < layout.priceAxisX && y >= layout.padTop && y <= layout.padTop + plotH) {
      const { tsToX, priceToY } = makeCoordHelpers(layout, plotH);
      let nextDrwCur: 'ns-resize' | 'ew-resize' | 'move' | null = null;
      const selDrwObj = selectedDrawingId ? drawings.find((d) => d.id === selectedDrawingId) : undefined;
      if (selDrwObj && selDrwObj.type !== 'long_pos' && selDrwObj.type !== 'short_pos') {
        if (selDrwObj.type === 'hline' && Math.abs(y - priceToY(selDrwObj.p1)) <= 8) {
          nextDrwCur = 'ns-resize';
        } else if (selDrwObj.type === 'avwap' && Math.hypot(x - tsToX(selDrwObj.t1), y - priceToY(selDrwObj.p1)) <= 12) {
          nextDrwCur = 'move';
        } else if (selDrwObj.t2 !== undefined && selDrwObj.p2 !== undefined) {
          const sx1 = tsToX(selDrwObj.t1);
          const sy1 = priceToY(selDrwObj.p1);
          const sx2 = tsToX(selDrwObj.t2);
          const sy2 = priceToY(selDrwObj.p2);
          if (Math.hypot(x - sx1, y - sy1) <= 10 || Math.hypot(x - sx2, y - sy2) <= 10) {
            nextDrwCur = 'move';
          } else if (selDrwObj.type === 'trendline' && distPointToSegment(x, y, sx1, sy1, sx2, sy2) <= 8) {
            nextDrwCur = 'move';
          } else if (
            (selDrwObj.type === 'rect' || selDrwObj.type === 'measure' || selDrwObj.type === 'date_price_range') &&
            x >= Math.min(sx1, sx2) - 5 &&
            x <= Math.max(sx1, sx2) + 5 &&
            y >= Math.min(sy1, sy2) - 5 &&
            y <= Math.max(sy1, sy2) + 5
          ) {
            nextDrwCur = 'move';
          }
        }
      }
      if (!nextDrwCur) {
        for (const drw of drawings) {
          if ((drw.type !== 'long_pos' && drw.type !== 'short_pos') || drw.t2 === undefined || drw.p2 === undefined || drw.p3 === undefined) continue;
          const x1 = tsToX(drw.t1);
          const x2 = Math.max(x1 + 36, tsToX(drw.t2));
          const midX = x1 + (x2 - x1) * 0.5;
          const yEntry = priceToY(drw.p1);
          const yTp = priceToY(drw.p2);
          const ySl = priceToY(drw.p3);
          if (
            Math.hypot(x - midX, y - yTp) <= 10 ||
            Math.hypot(x - midX, y - ySl) <= 10 ||
            (x >= x1 && x <= x2 && (Math.abs(y - yTp) <= 5 || Math.abs(y - ySl) <= 5 || Math.abs(y - yEntry) <= 6))
          ) {
            nextDrwCur = 'ns-resize';
            break;
          }
          if (Math.hypot(x - x2, y - yEntry) <= 10 || (Math.abs(x - x2) <= 6 && y >= Math.min(yTp, ySl) && y <= Math.max(yTp, ySl))) {
            nextDrwCur = 'ew-resize';
            break;
          }
          if (drw.id === selectedDrawingId && x >= x1 && x <= x2 && y >= Math.min(yTp, ySl) && y <= Math.max(yTp, ySl)) {
            nextDrwCur = 'move';
            break;
          }
        }
      }
      if (nextDrwCur !== hoveredDrwCursor) setHoveredDrwCursor(nextDrwCur);
    } else if (hoveredDrwCursor !== null) {
      setHoveredDrwCursor(null);
    }

    if (draftVpRange) {
      setDraftVpRange((prev) => (prev ? { ...prev, t2: snapPt.ts } : null));
    }

    if (draftDrawing) {
      setDraftDrawing((prev) => (prev ? { ...prev, t2: snapPt.ts, p2: snapPt.price } : null));
    }

    const vis = visibleWindow.slice;
    if (!vis.length || x < layout.padLeft || x > rect.width || y < layout.padTop || y > layout.padTop + plotH) {
      setHoverInfo(null);
      setWingHover(null);
      onHoverPriceChangeRef.current?.(null);
      return;
    }

    const { tsToX: _tsX, colW: vpColW } = makeCoordHelpers(layout, plotH);
    const inFixedVp = Boolean(
      showLeftVp &&
        vpSourceInfo.startTs !== null &&
        vpSourceInfo.endTs !== null &&
        x >= _tsX(vpSourceInfo.startTs) - vpColW * 0.5 &&
        x <= _tsX(vpSourceInfo.endTs) + vpColW * 0.5,
    );

    const hoveredWingSlot: 0 | 1 | 2 | null =
      showGexDeltaCol && gexVisible && chartButterflyGrid
        ? (([2, 1, 0] as const).find(
            (si) =>
              chartButterflyGrid.wings[si] &&
              layout.wingWidths[si] > 0 &&
              x >= layout.wingZeros[si] - layout.wingWidths[si] * 0.5 - 3 &&
              x <= layout.wingZeros[si] + layout.wingWidths[si] * 0.5 + 3,
          ) ?? null)
        : null;

    const colZone: 'plot' | 'axis' | 'gex' | 'dex' | 'dom' | 'vp' | 'of_delta' | 'tpo' =
      x >= layout.priceAxisX
        ? 'axis'
        : showTpoCol && layout.tpoInnerMaxW > 0 && x >= layout.priceAxisX - layout.tpoInnerMaxW
          ? 'tpo'
          : showDomCol && layout.domEdgeW > 0 && x >= layout.domLeft && x <= layout.domRight
            ? 'dom'
            : hoveredWingSlot !== null
              ? hoveredWingSlot === 0
                ? 'gex'
                : 'dex'
              : inFixedVp
                ? 'vp'
                : 'plot';

    const colW = layout.candleW / Math.max(visibleWindow.slotsCount, 1);
    const rawIdx = Math.floor((Math.min(x, layout.candleRight - 1) - layout.candleLeft) / Math.max(colW, 1) - visibleWindow.firstBarSlot);
    const candle = rawIdx >= 0 && rawIdx < vis.length ? vis[rawIdx] : null;
    const priceAtCursor = chartStats.maxP - ((y - layout.padTop) / plotH) * (chartStats.maxP - chartStats.minP);

    // Exact priceToY-anchored hover lookup for active butterfly cloud(s) (GEX/DEX + Volume/Delta)
    if (showGexDeltaCol && gexVisible && activeButterflyPair && chartButterflyGrid && hoveredWingSlot !== null) {
      const wingMeta = chartButterflyGrid.wings[hoveredWingSlot];
      if (!wingMeta || (wingMeta.kind === 'vp' && !wingMeta.ready) || wingMeta.rows.length === 0) {
        setWingHover(null);
      } else if (wingMeta.kind === 'vp') {
        const spanP = Math.max(chartStats.maxP - chartStats.minP, 1e-6);
        const binPitchPx = (wingMeta.binStep / spanP) * plotH;
        const maxSnap = Math.max(8, Math.min(28, binPitchPx * 0.65));
        let bestRow: (typeof wingMeta.rows)[number] | null = null;
        let bestDist = maxSnap + 1;
        for (let i = 0; i < wingMeta.rows.length; i++) {
          const item = wingMeta.rows[i];
          const barY = layout.padTop + ((chartStats.maxP - item.price) / spanP) * plotH;
          if (barY < layout.padTop - maxSnap || barY > layout.padTop + plotH + maxSnap) continue;
          const d = Math.abs(barY - y);
          if (d <= maxSnap && d < bestDist) {
            bestDist = d;
            bestRow = item;
          }
        }
        if (bestRow) {
          const vpSide: 'delta' | 'volume' = x < layout.wingZeros[hoveredWingSlot] ? 'delta' : 'volume';
          setWingHover({
            cloudId: 'volume_delta',
            strikeKey: bestRow.binIdx,
            label: vpSide === 'volume' ? `Volume · ${wingMeta.tfLabel}` : `Delta · ${wingMeta.tfLabel}`,
            metric: 'vp_delta',
            strike: bestRow.price,
            nqStrike: bestRow.price,
            putVal: null,
            callVal: null,
            netVal: bestRow.vol,
            callOi: 0,
            putOi: 0,
            confPct: null,
            isCw: false,
            isPw: false,
            isFlip: false,
            vpVol: bestRow.vol,
            vpDelta: bestRow.delta,
            vpPosDelta: bestRow.posDelta,
            vpNegDelta: bestRow.negDelta,
            vpSide,
            vpIsPoc: bestRow.isPoc,
            vpInVa: bestRow.inVa,
            vpTfLabel: wingMeta.tfLabel,
            vpCandles: wingMeta.candleCount,
            x: e.clientX,
            y: e.clientY,
          });
        } else {
          setWingHover(null);
        }
      } else {
        const spanP = Math.max(chartStats.maxP - chartStats.minP, 1e-6);
        const strikePitchPx = (wingMeta.medianStrikeStep / spanP) * plotH;
        const maxHoverSnapPx = Math.max(10, Math.min(36, strikePitchPx * 0.48));
        let bestItem: (typeof wingMeta.rows)[number] | null = null;
        let bestDist = maxHoverSnapPx + 1;
        for (let i = 0; i < wingMeta.rows.length; i++) {
          const item = wingMeta.rows[i];
          const barY = layout.padTop + ((chartStats.maxP - item.nqStrike) / spanP) * plotH;
          if (barY < layout.padTop - maxHoverSnapPx || barY > layout.padTop + plotH + maxHoverSnapPx) continue;
          const d = Math.abs(barY - y);
          if (d <= maxHoverSnapPx && d < bestDist) {
            bestDist = d;
            bestItem = item;
          }
        }
        if (bestItem) {
          const r = bestItem.row;
          const isGex = wingMeta.meta.metric === 'gex';
          const putVal = isGex ? (typeof r.put_gex === 'number' ? r.put_gex : null) : (typeof r.put_dex === 'number' ? r.put_dex : null);
          const callVal = isGex ? (typeof r.call_gex === 'number' ? r.call_gex : null) : (typeof r.call_dex === 'number' ? r.call_dex : null);
          const netVal = isGex ? r.gex : r.dex;
          const confPct = isGex ? (r.gex_confidence_pct ?? null) : (r.dex_confidence_pct ?? null);
          const isCw = isGex && wingMeta.walls.cw !== null && Math.abs(r.nq_strike - wingMeta.walls.cw) <= chartButterflyGrid.wallTol;
          const isPw = isGex && wingMeta.walls.pw !== null && Math.abs(r.nq_strike - wingMeta.walls.pw) <= chartButterflyGrid.wallTol;
          const isPeakPosDex = !isGex && bestItem.strikeKey === wingMeta.peakPosDexKey;
          const isPeakNegDex = !isGex && bestItem.strikeKey === wingMeta.peakNegDexKey;
          setWingHover({
            cloudId: wingMeta.id,
            strikeKey: bestItem.strikeKey,
            label: wingMeta.meta.label,
            metric: wingMeta.meta.metric,
            strike: r.strike,
            nqStrike: r.nq_strike,
            putVal,
            callVal,
            netVal,
            callOi: r.call_oi,
            putOi: r.put_oi,
            confPct,
            isCw,
            isPw,
            isFlip: isGex && bestItem.strikeKey === wingMeta.flipKey,
            isPeakPosDex,
            isPeakNegDex,
            isSpot: bestItem.strikeKey === wingMeta.spotKey,
            x: e.clientX,
            y: e.clientY,
          });
        } else {
          setWingHover(null);
        }
      }
    } else if (wingHover !== null) {
      setWingHover(null);
    }

    const commitHoverState = () => {
      lastHoverCommitMsRef.current = Date.now();
      let closestLevel: OrderflowCandleLevel | null = null;
      if (candle) {
        let bestDist = Number.POSITIVE_INFINITY;
        for (const lv of candle.levels) {
          const d = Math.abs(lv.price - priceAtCursor);
          if (d < bestDist) {
            bestDist = d;
            closestLevel = lv;
          }
        }
      }

      const binIdx = Math.min(
        sideProfiles.binCount - 1,
        Math.max(0, Math.floor((priceAtCursor - chartStats.minP) / Math.max(sideProfiles.binStep, 1e-6))),
      );
      const vpVol = sideProfiles.vpTotals[binIdx] || 0;
      const vpSharePct = sideProfiles.vpSum > 0 ? (vpVol / sideProfiles.vpSum) * 100 : 0;
      const ofDeltaVal = sideProfiles.ofDeltaByBin[binIdx] ?? null;
      const tpoCount = sideProfiles.tpoBins[binIdx]?.length || 0;
      const binLoP = chartStats.minP + binIdx * sideProfiles.binStep;
      const binHiP = binLoP + sideProfiles.binStep;
      let domBid = 0;
      for (const b of domBookRef.current.bids.values()) {
        if (b.price >= binLoP && b.price <= binHiP) domBid += b.size;
      }
      let domAsk = 0;
      for (const a of domBookRef.current.asks.values()) {
        if (a.price >= binLoP && a.price <= binHiP) domAsk += a.size;
      }

      let nearestGex: GexStrikeRow | null = null;
      let bestGexDist = Number.POSITIVE_INFINITY;
      for (const r of sideProfiles.visibleGexRows) {
        const d = Math.abs(r.nq_strike - priceAtCursor);
        if (d < bestGexDist) {
          bestGexDist = d;
          nearestGex = r;
        }
      }
      const maxSnapDist = Math.max((chartStats.maxP - chartStats.minP) * 0.04, sideProfiles.binStep);
      const snappedGex = nearestGex && bestGexDist <= maxSnapDist ? nearestGex : null;
      const gexVal = snappedGex ? snappedGex.gex : null;
      const deltaVal = snappedGex ? snappedGex.dex : null;

      let zoneStatus: {
        inside: boolean;
        label: string;
        kind: 'CW' | 'PW' | 'FLIP' | 'GEX' | 'DEX';
        strike: number;
        low: number;
        high: number;
        distPts: number;
      } | null = null;
      if (sideProfiles.gexRejectionZones.length > 0) {
        const insideZone = sideProfiles.gexRejectionZones.find(
          (z) => priceAtCursor >= z.low && priceAtCursor <= z.high,
        );
        if (insideZone) {
          zoneStatus = {
            inside: true,
            label: insideZone.tag,
            kind: insideZone.kind,
            strike: insideZone.strike,
            low: insideZone.low,
            high: insideZone.high,
            distPts: 0,
          };
        } else {
          let nearestZ = sideProfiles.gexRejectionZones[0];
          let minEdgeDist = Number.POSITIVE_INFINITY;
          for (const z of sideProfiles.gexRejectionZones) {
            const edgeD = priceAtCursor < z.low ? z.low - priceAtCursor : priceAtCursor - z.high;
            if (edgeD < minEdgeDist) {
              minEdgeDist = edgeD;
              nearestZ = z;
            }
          }
          zoneStatus = {
            inside: false,
            label: nearestZ.tag,
            kind: nearestZ.kind,
            strike: nearestZ.strike,
            low: nearestZ.low,
            high: nearestZ.high,
            distPts: minEdgeDist,
          };
        }
      }

      setHoverInfo((prev) => {
        if (
          prev &&
          prev.colZone === colZone &&
          (prev.candle?.t ?? null) === (candle?.t ?? null) &&
          (prev.level?.price ?? null) === (closestLevel?.price ?? null) &&
          (prev.zoneStatus?.label ?? null) === (zoneStatus?.label ?? null) &&
          Math.abs(prev.priceAtCursor - priceAtCursor) < Math.max(sideProfiles.binStep * 0.25, 0.25)
        ) {
          return prev;
        }
        return {
          candle,
          level: closestLevel,
          priceAtCursor,
          colZone,
          zoneStatus,
          colMetrics: {
            gexVal,
            deltaVal,
            ofDeltaVal,
            gexConf: snappedGex?.gex_confidence_pct ?? null,
            dexConf: snappedGex?.dex_confidence_pct ?? null,
            gexStatus: snappedGex?.status ?? null,
            vpVol,
            vpSharePct,
            tpoCount,
            domBid,
            domAsk,
          },
        };
      });
      const nextHoverTs = candle?.t ?? null;
      if (lastSyncHoverTsRef.current !== nextHoverTs) {
        lastSyncHoverTsRef.current = nextHoverTs;
        onHoverCandleTsChangeRef.current?.(nextHoverTs);
      }
      onHoverPriceChangeRef.current?.(priceAtCursor);
    };

    const nowMs = Date.now();
    if (nowMs - lastHoverCommitMsRef.current >= 100) {
      if (hoverCommitTimerRef.current !== null) {
        window.clearTimeout(hoverCommitTimerRef.current);
        hoverCommitTimerRef.current = null;
      }
      commitHoverState();
    } else {
      if (hoverCommitTimerRef.current !== null) {
        window.clearTimeout(hoverCommitTimerRef.current);
      }
      hoverCommitTimerRef.current = window.setTimeout(() => {
        hoverCommitTimerRef.current = null;
        commitHoverState();
      }, 100);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (dragRafRef.current !== null) {
      cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = null;
    }
    if (pendingDragRef.current || lastDragCommitRef.current) {
      const p = { ...(lastDragCommitRef.current || {}), ...(pendingDragRef.current || {}) };
      pendingDragRef.current = null;
      lastDragCommitRef.current = null;
      liveDragViewportRef.current = null;
      if (p.panBars !== undefined) setPanBars(p.panBars);
      if (p.autoFitY !== undefined) setAutoFitY(p.autoFitY);
      if (p.yCenter !== undefined) setYCenterOverride(p.yCenter);
      if (p.ySpan !== undefined) setYSpanOverride(p.ySpan);
    } else {
      liveDragViewportRef.current = null;
    }
    const ds = dragStateRef.current;
    if (ds.mode === 'drag_price_line' && ds.dragLine && draggingLineOverride) {
      onPriceLineChangeRef.current?.(ds.dragLine, draggingLineOverride.price);
      setDraggingLineOverride(null);
    }
    if (ds.mode === 'pan_plot' && !ds.moved && activeTool === 'pan' && canvasRef.current) {
      const rect = canvasRef.current.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const layout = getLayout(rect.width);
      const plotH = Math.max(180, canvasTotalH - layout.padTop - layout.footerH - layout.cvdPaneH - layout.rsiPaneH - layout.overlaySubPaneH);
      const vis = visibleWindow.slice;
      if (vis.length > 0 && x >= layout.candleLeft && x < layout.candleRight && y >= layout.padTop && y <= layout.padTop + plotH) {
        const { tsToX, priceToY, yToPrice } = makeCoordHelpers(layout, plotH);
        let clickedMarkerIdx = -1;
        if (onMarkerClick && effectiveTradeMarkers.length > 0) {
          let bestDist = 18;
          for (let i = 0; i < effectiveTradeMarkers.length; i++) {
            const mk = effectiveTradeMarkers[i];
            const dist = Math.hypot(x - tsToX(mk.time), y - priceToY(mk.price));
            if (dist <= bestDist) {
              bestDist = dist;
              clickedMarkerIdx = i;
            }
          }
        }
        if (clickedMarkerIdx >= 0) {
          onMarkerClick?.(effectiveTradeMarkers[clickedMarkerIdx], clickedMarkerIdx);
        } else if (onBarClick) {
          const colW = layout.candleW / Math.max(visibleWindow.slotsCount, 1);
          const rawIdx = Math.floor((x - layout.candleLeft) / Math.max(colW, 1) - visibleWindow.firstBarSlot);
          if (rawIdx >= 0 && rawIdx < vis.length) {
            onBarClick(vis[rawIdx], visibleWindow.startIdx + rawIdx, yToPrice(y));
          }
        }
      }
    }
    if (ds.mode !== 'none') {
      dragStateRef.current.mode = 'none';
      dragStateRef.current.dragLine = null;
      setIsDragging(false);
      try {
        canvasRef.current?.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
    }
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const layout = getLayout(rect.width);
    if (x <= LEFT_PRICE_W || (x >= layout.priceAxisX && x <= layout.priceAxisX + layout.priceAxisW)) {
      setAutoFitY(true);
      setYCenterOverride(null);
      setYSpanOverride(null);
    } else if (x >= layout.padLeft && x < layout.priceAxisX && activeTool === 'pan') {
      setAutoFitY(true);
      setYCenterOverride(null);
      setYSpanOverride(null);
      setPanBars(0);
    }
  };

  // Right-click any Drawing, Anchored VWAP, or Fixed Range VP edge to delete immediately
  const handleContextMenu = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const layout = getLayout(rect.width);
    const plotH = Math.max(180, canvasTotalH - layout.padTop - layout.footerH - layout.cvdPaneH - layout.rsiPaneH - layout.overlaySubPaneH);
    if (x < layout.padLeft || x >= layout.priceAxisX || y < layout.padTop || y > layout.padTop + plotH) return;
    const { tsToX, priceToY, colW } = makeCoordHelpers(layout, plotH);

    // Check drawings & Anchored VWAPs first
    for (let i = drawings.length - 1; i >= 0; i--) {
      const drw = drawings[i];
      let matched = false;
      if (drw.type === 'hline' && Math.abs(y - priceToY(drw.p1)) <= 7) matched = true;
      else if (drw.type === 'avwap') {
        if (Math.hypot(x - tsToX(drw.t1), y - priceToY(drw.p1)) <= 12) matched = true;
        else {
          let cumV = 0;
          let cumPV = 0;
          let prevPt: { x: number; y: number } | null = null;
          for (const bar of activeCandles) {
            if (bar.t < drw.t1) continue;
            const tp = (bar.h + bar.l + bar.c) / 3;
            const vol = Math.max(bar.v, 1);
            cumV += vol;
            cumPV += tp * vol;
            const curPt = { x: tsToX(bar.t), y: priceToY(cumPV / cumV) };
            if (prevPt && distPointToSegment(x, y, prevPt.x, prevPt.y, curPt.x, curPt.y) <= 9) {
              matched = true;
              break;
            }
            prevPt = curPt;
          }
        }
      } else if (drw.type === 'trendline' && drw.t2 !== undefined && drw.p2 !== undefined) {
        if (distPointToSegment(x, y, tsToX(drw.t1), priceToY(drw.p1), tsToX(drw.t2), priceToY(drw.p2)) <= 8) matched = true;
      } else if ((drw.type === 'rect' || drw.type === 'measure' || drw.type === 'date_price_range') && drw.t2 !== undefined && drw.p2 !== undefined) {
        const rx1 = tsToX(drw.t1);
        const ry1 = priceToY(drw.p1);
        const rx2 = tsToX(drw.t2);
        const ry2 = priceToY(drw.p2);
        if (x >= Math.min(rx1, rx2) - 6 && x <= Math.max(rx1, rx2) + 6 && y >= Math.min(ry1, ry2) - 6 && y <= Math.max(ry1, ry2) + 6) {
          matched = true;
        }
      } else if ((drw.type === 'long_pos' || drw.type === 'short_pos') && drw.t2 !== undefined && drw.p2 !== undefined && drw.p3 !== undefined) {
        const x1 = tsToX(drw.t1);
        const x2 = Math.max(x1 + 36, tsToX(drw.t2));
        const yLo = Math.min(priceToY(drw.p2), priceToY(drw.p3));
        const yHi = Math.max(priceToY(drw.p2), priceToY(drw.p3));
        if (x >= x1 - 6 && x <= x2 + 6 && y >= yLo - 6 && y <= yHi + 6) {
          matched = true;
        }
      } else if (drw.type === 'fib' && drw.t2 !== undefined && drw.p2 !== undefined) {
        const fx1 = tsToX(drw.t1);
        const fx2 = tsToX(drw.t2);
        const xMin = Math.min(fx1, fx2);
        const xMax = Math.max(xMin + 96, Math.max(fx1, fx2));
        if (x >= xMin - 6 && x <= xMax + 6) {
          const ratios = drw.showExtensions ? [...FIB_LEVELS, ...FIB_EXTENSION_LEVELS] : FIB_LEVELS;
          for (const ratio of ratios) {
            if (Math.abs(y - priceToY(drw.p2 + (drw.p1 - drw.p2) * ratio)) <= 7) {
              matched = true;
              break;
            }
          }
        }
      }
      if (matched) {
        e.preventDefault();
        setDrawings((prev) => prev.filter((d) => d.id !== drw.id));
        if (selectedDrawingId === drw.id) setSelectedObject(null);
        return;
      }
    }

    // Check Fixed Range VP edge/box right-click to clear
    if (fixedVpRange && showLeftVp) {
      const rx0 = Math.max(layout.candleLeft, Math.min(layout.candleRight, tsToX(Math.min(fixedVpRange.t1, fixedVpRange.t2)) - colW * 0.5));
      const rx1 = Math.max(layout.candleLeft, Math.min(layout.candleRight, tsToX(Math.max(fixedVpRange.t1, fixedVpRange.t2)) + colW * 0.5));
      if (Math.abs(x - rx0) <= 10 || Math.abs(x - rx1) <= 10) {
        e.preventDefault();
        setFixedVpRange(null);
        setDraftVpRange(null);
        if (selectedObject?.kind === 'vp_range') setSelectedObject(null);
      }
    }
  };

  const handleJumpToDatetime = () => {
    if (!dateInput) return;
    let parsed = Number.NaN;
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(dateInput.trim());
    if (m) {
      const [, yy, mm, dd, hh, min] = m;
      if (activeTz === 'ET') {
        parsed = etWallTimeToUtcMs(Number(yy), Number(mm) - 1, Number(dd), Number(hh), Number(min), 0);
      } else if (activeTz === 'UTC') {
        parsed = Date.UTC(Number(yy), Number(mm) - 1, Number(dd), Number(hh), Number(min), 0);
      } else {
        parsed = new Date(dateInput).getTime();
      }
    } else {
      parsed = new Date(dateInput).getTime();
    }
    if (!Number.isFinite(parsed)) return;
    if (parsed >= Date.now() - 1_000) {
      onEndTsChange(null);
      setPanBars(0);
    } else {
      onEndTsChange(parsed);
      setPanBars(0);
    }
  };

  const handleResetView = () => {
    onEndTsChange(null);
    setPanBars(0);
    setAutoFitY(true);
    setYCenterOverride(null);
    setYSpanOverride(null);
  };

  const vis = visibleWindow.slice;
  const activeCandle = hoverInfo?.candle || vis[vis.length - 1] || null;
  const activeLevel = hoverInfo?.level || null;

  return (
    <div
      ref={wrapperRef}
      className={
        isFullscreen
          ? 'fixed inset-0 z-50 bg-[#0a0d14] text-slate-100 flex flex-col overflow-hidden'
          : 'rounded-lg border border-[#1e2736] bg-[#0a0d14] text-slate-100 overflow-hidden shadow-lg'
      }
    >
      {/* Clean Single-Row Institutional Toolbar */}
      <div className="px-3.5 py-2 border-b border-[#1e2736] bg-[#0e121a] flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-2 text-xs font-mono pr-1 tabular-nums">
            <span className="font-bold text-slate-100">{symbol}</span>
            {liveGexContext.netGex !== null && (
              <>
                <span className="text-slate-600">·</span>
                <span className={liveGexContext.netGex >= 0 ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                  GEX {fmtCompactMoney(liveGexContext.netGex)}
                </span>
              </>
            )}
            {liveGexContext.netDex !== null && (
              <>
                <span className="text-slate-600">·</span>
                <span className={liveGexContext.netDex >= 0 ? 'text-sky-400 font-semibold' : 'text-violet-400 font-semibold'}>
                  DEX {fmtCompactMoney(liveGexContext.netDex)}
                </span>
              </>
            )}
            {vixSpot > 0 && (
              <>
                <span className="text-slate-600">·</span>
                <span className="text-amber-300 font-semibold">VIX {vixSpot.toFixed(2)}</span>
              </>
            )}
          </div>

          <div className="flex items-center gap-0.5 p-0.5 bg-[#151b26] rounded border border-[#1e2736]">
            {PRIMARY_TIMEFRAMES.map((tf) => (
              <button
                key={tf}
                type="button"
                onClick={() => onTimeframeChange(tf)}
                className={`px-2 py-0.5 text-[11px] font-mono rounded transition-colors whitespace-nowrap shrink-0 ${
                  timeframe === tf ? 'bg-sky-600 text-white font-semibold' : 'text-slate-400 hover:text-slate-100'
                }`}
              >
                {tf}
              </button>
            ))}
            <select
              value={SUBMINUTE_TIMEFRAMES.includes(timeframe) ? timeframe : ''}
              onChange={(e) => {
                if (e.target.value) onTimeframeChange(e.target.value as OrderflowTimeframe);
              }}
              aria-label="Sub-minute tick timeframes"
              className={`px-1.5 py-0.5 text-[11px] font-mono rounded bg-transparent focus:outline-none cursor-pointer ${
                SUBMINUTE_TIMEFRAMES.includes(timeframe) ? 'text-sky-400 font-semibold' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <option value="" disabled className="bg-[#0e121a]">
                Sec ▾
              </option>
              {SUBMINUTE_TIMEFRAMES.map((stf) => (
                <option key={stf} value={stf} className="bg-[#0e121a]">
                  {stf}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Clean Right Utility Controls (TradingView-Style: Clouds · Indicators · Drawings · Replay · Palette · Zoom · Live · Full) */}
        <div className="flex flex-wrap items-center gap-1.5 text-xs font-mono">
          {showGexDeltaCol && gexVisible && activeButterflyPair && (
            <>
              <ButterflyCloudSelectorInline
                compact
                value={activeButterflyPair}
                onChange={handleButterflyPairChange}
              />
              {([0, 1, 2] as const).map((slotIdx) => {
                if (activeButterflyPair[slotIdx] !== 'volume_delta') return null;
                const savedTf = vpButterflyTfs[slotIdx];
                const picker = vpPickerState[slotIdx];
                const isOpen = picker && picker.step !== 'done';
                const wingInfo = chartButterflyGrid?.wings[slotIdx];
                const tfLabel =
                  wingInfo && wingInfo.kind === 'vp' && wingInfo.ready && (savedTf?.unit === 'current_day' || savedTf?.unit === 'previous_day')
                    ? wingInfo.tfLabel
                    : formatVpButterflyTf(savedTf);
                return (
                  <button
                    key={`vp-tf-btn-${slotIdx}`}
                    type="button"
                    onClick={() =>
                      setVpPickerState((cur) => ({
                        ...cur,
                        [slotIdx]:
                          isOpen && savedTf
                            ? { step: 'done', unit: savedTf.unit }
                            : { step: 'unit', unit: null },
                      }))
                    }
                    title={`Change Volume / Delta Profile timeframe (Wing ${slotIdx + 1})`}
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] font-mono font-semibold transition-colors whitespace-nowrap shrink-0 ${
                      isOpen
                        ? 'border-yellow-400 bg-yellow-400/20 text-yellow-100'
                        : 'border-yellow-400/50 bg-[#0b0f17] text-yellow-200 hover:border-yellow-300 hover:bg-yellow-400/10'
                    }`}
                  >
                    {savedTf?.unit === 'current_day' && (
                      <span className="inline-block w-1.5 h-1.5 rounded-full bg-emerald-400" />
                    )}
                    <span>VP TF: {tfLabel}</span>
                    <ChevronDown className={`w-3 h-3 opacity-80 transition-transform ${isOpen ? 'rotate-180' : ''}`} />
                  </button>
                );
              })}
            </>
          )}
          {/* Indicators Tab / Modal */}
          <div className="relative" ref={settingsRef}>
            {(() => {
              const activeIndCount =
                (vwapCfg.enabled && vwapCfg.visible ? 1 : 0) +
                (hvnCfg.enabled && hvnCfg.visible ? 1 : 0) +
                (simpleTpoCfg.enabled && simpleTpoCfg.visible ? 1 : 0) +
                (deltaFlipCfg.enabled && deltaFlipCfg.visible ? 1 : 0) +
                (poorHlCfg.enabled && poorHlCfg.visible ? 1 : 0) +
                (orbCfg.enabled && orbCfg.visible ? 1 : 0) +
                (sessionLevelsCfg.enabled && sessionLevelsCfg.visible ? 1 : 0) +
                (gexVisible ? 1 : 0) +
                (bubblesCfg.enabled && bubblesCfg.visible ? 1 : 0) +
                (effectiveDomActive ? 1 : 0) +
                (showCvdPane && cvdVisible ? 1 : 0) +
                (rsiCfg.enabled && rsiCfg.visible ? 1 : 0);
              return (
                <button
                  type="button"
                  onClick={() => setSettingsOpen((v) => !v)}
                  title="Indicators, GEX/DEX, Volume Profiles & Chart Settings"
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded border transition-colors whitespace-nowrap shrink-0 ${
                    settingsOpen
                      ? 'border-sky-500 bg-sky-600 text-white font-semibold'
                      : 'border-[#1e2736] bg-[#151b26] text-slate-200 hover:border-slate-500'
                  }`}
                >
                  <Activity className="w-3.5 h-3.5 text-sky-400" />
                  <span>Indicators</span>
                  {activeIndCount > 0 && (
                    <span className="px-1 rounded bg-sky-500/20 text-sky-300 text-[10px] font-semibold">
                      {activeIndCount}
                    </span>
                  )}
                  <ChevronDown className={`w-3 h-3 opacity-70 transition-transform ${settingsOpen ? 'rotate-180' : ''}`} />
                </button>
              );
            })()}

            {settingsOpen && (
              <div
                style={popoverCoords.indicators}
                className="fixed z-[80] overflow-y-auto rounded-lg border border-[#283449] bg-[#111621] shadow-2xl p-3 space-y-3 text-xs font-sans"
              >
                {/* Modal Header */}
                <div className="flex items-center justify-between gap-2 pb-2 border-b border-[#1e2736]">
                  {indicatorsTab === 'all' ? (
                    <div className="flex items-center gap-2 font-mono text-[11px] font-semibold text-slate-100">
                      <Activity className="w-3.5 h-3.5 text-sky-400" />
                      <span>Indicators &amp; Exposure</span>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setIndicatorsTab('all')}
                      className="inline-flex items-center gap-1 text-[11px] font-mono font-semibold text-sky-300 hover:text-sky-200"
                    >
                      <ChevronLeft className="w-3.5 h-3.5" />
                      <span>Back to Indicators</span>
                    </button>
                  )}
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setIndicatorsTab(indicatorsTab === 'pine' ? 'all' : 'pine')}
                      className={`px-2 py-0.5 rounded font-mono text-[10px] border transition-colors ${
                        indicatorsTab === 'pine'
                          ? 'border-emerald-500 bg-emerald-500/20 text-emerald-200'
                          : 'border-[#1e2736] bg-[#151b26] text-emerald-300/90 hover:text-emerald-200'
                      }`}
                    >
                      Pine v5 ({savedPineScripts.filter((s) => s.enabled).length})
                    </button>
                    <button
                      type="button"
                      onClick={() => setIndicatorsTab(indicatorsTab === 'style' ? 'all' : 'style')}
                      className={`px-2 py-0.5 rounded font-mono text-[10px] border transition-colors ${
                        indicatorsTab === 'style'
                          ? 'border-sky-500 bg-sky-500/20 text-sky-200'
                          : 'border-[#1e2736] bg-[#151b26] text-slate-300 hover:text-white'
                      }`}
                    >
                      Style &amp; Sync
                    </button>
                    <button
                      type="button"
                      onClick={() => setSettingsOpen(false)}
                      className="p-1 text-slate-400 hover:text-white"
                      aria-label="Close indicators panel"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                {/* All Indicators Directory */}
                {indicatorsTab === 'all' && (
                  <div className="space-y-2.5">
                    <div className="relative">
                      <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        type="text"
                        value={indicatorSearch}
                        onChange={(e) => setIndicatorSearch(e.target.value)}
                        placeholder="Search VWAP, TPO, Delta Flip, ORB, VP, GEX, DOM..."
                        className="w-full pl-8 pr-2.5 py-1.5 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-200 placeholder:text-slate-500 text-xs focus:outline-none focus:border-sky-500"
                      />
                    </div>

                    <div className="space-y-1.5">
                      {(
                        [
                          {
                            id: 'vwap' as const,
                            title: 'VWAP + Stdev & Auto Swing AVWAP',
                            subtitle: `${vwapCfg.anchor.toUpperCase()} · ${vwapCfg.source.toUpperCase()} · ${[vwapCfg.band1Enabled && `${vwapCfg.band1Mult}σ`, vwapCfg.band2Enabled && `${vwapCfg.band2Mult}σ`, vwapCfg.band3Enabled && `${vwapCfg.band3Mult}σ`].filter(Boolean).join('/') || 'No Bands'}`,
                            enabled: vwapCfg.enabled,
                            visible: vwapCfg.visible,
                            accent: 'text-sky-300',
                            onToggle: (v: boolean) => setVwapCfg((p) => ({ ...p, enabled: v })),
                            onVis: () => setVwapCfg((p) => ({ ...p, visible: !p.visible })),
                          },
                          {
                            id: 'hvn' as const,
                            title: 'HVN Levels',
                            subtitle: `Imb ≥ ${hvnCfg.minImbalancePct}% · ${computedHvnZones.length}/${hvnCfg.maxZones} levels`,
                            enabled: hvnCfg.enabled,
                            visible: hvnCfg.visible,
                            accent: 'text-emerald-300',
                            onToggle: (v: boolean) => setHvnCfg((p) => ({ ...p, enabled: v })),
                            onVis: () => setHvnCfg((p) => ({ ...p, visible: !p.visible })),
                          },
                          {
                            id: 'tpo' as const,
                            title: 'Simple TPO Profile',
                            subtitle: `${simpleTpoCfg.anchor.toUpperCase()} · ${simpleTpoCfg.blockMinutes}m blocks · POC/VA`,
                            enabled: simpleTpoCfg.enabled,
                            visible: simpleTpoCfg.visible,
                            accent: 'text-violet-300',
                            onToggle: (v: boolean) => setSimpleTpoCfg((p) => ({ ...p, enabled: v })),
                            onVis: () => setSimpleTpoCfg((p) => ({ ...p, visible: !p.visible })),
                          },
                          {
                            id: 'delta_flip' as const,
                            title: 'Delta Flip / Zero-Cross',
                            subtitle: `Min |Δ| ≥ ${deltaFlipCfg.minDeltaMag} · ${computedDeltaFlips.length} signals`,
                            enabled: deltaFlipCfg.enabled,
                            visible: deltaFlipCfg.visible,
                            accent: 'text-emerald-300',
                            onToggle: (v: boolean) => setDeltaFlipCfg((p) => ({ ...p, enabled: v })),
                            onVis: () => setDeltaFlipCfg((p) => ({ ...p, visible: !p.visible })),
                          },
                          {
                            id: 'poor_hl' as const,
                            title: 'Poor High / Poor Low',
                            subtitle: `Tol ${poorHlCfg.toleranceTicks} ticks · ${computedPoorHl.length} levels`,
                            enabled: poorHlCfg.enabled,
                            visible: poorHlCfg.visible,
                            accent: 'text-amber-300',
                            onToggle: (v: boolean) => setPoorHlCfg((p) => ({ ...p, enabled: v })),
                            onVis: () => setPoorHlCfg((p) => ({ ...p, visible: !p.visible })),
                          },
                          {
                            id: 'orb' as const,
                            title: 'Opening Range Breakout (ORB)',
                            subtitle: `${orbCfg.durationMins}m RTH Box · ${computedOrbBoxes.length} boxes`,
                            enabled: orbCfg.enabled,
                            visible: orbCfg.visible,
                            accent: 'text-sky-300',
                            onToggle: (v: boolean) => setOrbCfg((p) => ({ ...p, enabled: v })),
                            onVis: () => setOrbCfg((p) => ({ ...p, visible: !p.visible })),
                          },
                          {
                            id: 'levels' as const,
                            title: 'Session Key Levels (nPOC / IB / ON / PD)',
                            subtitle: computedSessionLevels.summaryText,
                            enabled: sessionLevelsCfg.enabled,
                            visible: sessionLevelsCfg.visible,
                            accent: 'text-yellow-300',
                            onToggle: (v: boolean) => setSessionLevelsCfg((p) => ({ ...p, enabled: v })),
                            onVis: () => setSessionLevelsCfg((p) => ({ ...p, visible: !p.visible })),
                          },
                          {
                            id: 'gex' as const,
                            title: 'GEX & DEX Exposure',
                            subtitle: activeGexLegendMeta.subtitle,
                            enabled: gexVisible,
                            visible: gexVisible,
                            accent: 'text-emerald-400',
                            onToggle: (v: boolean) => setGexVisible(v),
                            onVis: () => setGexVisible((v) => !v),
                          },
                          {
                            id: 'dom' as const,
                            title: 'Right-Edge Resting DOM Orders',
                            subtitle: `${domCfg.maxLevels}L/side · Min ${domCfg.minSizeFilter} · Labels ≥ ${domCfg.labelMinSize}`,
                            enabled: showDomCol && domCfg.enabled,
                            visible: domCfg.visible,
                            accent: 'text-cyan-300',
                            onToggle: (v: boolean) => {
                              setShowDomCol(v);
                              setDomCfg((p) => ({ ...p, enabled: v }));
                            },
                            onVis: () => setDomCfg((p) => ({ ...p, visible: !p.visible })),
                          },
                          {
                            id: 'cvd' as const,
                            title: 'CVD & Delta Histogram Sub-Pane',
                            subtitle: 'Cumulative Delta + Auto DIV',
                            enabled: showCvdPane,
                            visible: cvdVisible,
                            accent: 'text-teal-300',
                            onToggle: (v: boolean) => setShowCvdPane(v),
                            onVis: () => setCvdVisible((v) => !v),
                          },
                          {
                            id: 'rsi' as const,
                            title: 'RSI Sub-Pane Oscillator',
                            subtitle: `Len ${rsiCfg.period} · OB ${rsiCfg.ob} / OS ${rsiCfg.os}`,
                            enabled: rsiCfg.enabled,
                            visible: rsiCfg.visible,
                            accent: 'text-violet-300',
                            onToggle: (v: boolean) => setRsiCfg((p) => ({ ...p, enabled: v })),
                            onVis: () => setRsiCfg((p) => ({ ...p, visible: !p.visible })),
                          },
                          {
                            id: 'bubbles' as const,
                            title: 'Absorption & Exhaustion Bubbles',
                            subtitle: `≥ ${bubblesCfg.minLots} lots · ${bubblesCfg.showAbsorption ? 'Abs' : ''}${bubblesCfg.showAbsorption && bubblesCfg.showExhaustion ? '+' : ''}${bubblesCfg.showExhaustion ? 'Exh' : ''} · ${bubblesCfg.sizeScale.toFixed(1)}x`,
                            enabled: bubblesCfg.enabled,
                            visible: bubblesCfg.visible,
                            accent: 'text-emerald-300',
                            onToggle: (v: boolean) => setBubblesCfg((p) => ({ ...p, enabled: v })),
                            onVis: () => setBubblesCfg((p) => ({ ...p, visible: !p.visible })),
                          },
                        ]
                      )
                        .filter((row) => {
                          const q = indicatorSearch.trim().toLowerCase();
                          if (!q) return true;
                          return row.title.toLowerCase().includes(q) || row.subtitle.toLowerCase().includes(q);
                        })
                        .map((row) => (
                          <div
                            key={row.id}
                            className="px-2.5 py-2 rounded border border-[#1e2736] bg-[#0c1018] flex items-center justify-between gap-2"
                          >
                            <label className="flex items-center gap-2 min-w-0 flex-1 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={row.enabled}
                                onChange={(e) => row.onToggle(e.target.checked)}
                                className="accent-sky-500 shrink-0"
                              />
                              <div className="min-w-0">
                                <div className={`font-semibold truncate ${row.enabled ? row.accent : 'text-slate-400'}`}>
                                  {row.title}
                                </div>
                                <div className="text-[10px] font-mono text-slate-500 truncate">{row.subtitle}</div>
                              </div>
                            </label>
                            <div className="flex items-center gap-1 shrink-0">
                              <button
                                type="button"
                                onClick={row.onVis}
                                title={row.visible ? 'Hide from chart' : 'Show on chart'}
                                className={`p-1 rounded border border-[#1e2736] bg-[#151b26] transition-colors ${
                                  row.visible && row.enabled ? 'text-slate-200 hover:text-white' : 'text-slate-500 hover:text-slate-300'
                                }`}
                              >
                                {row.visible ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
                              </button>
                              <button
                                type="button"
                                onClick={() => setIndicatorsTab(row.id)}
                                title={`Configure ${row.title}`}
                                className="p-1 rounded border border-[#1e2736] bg-[#151b26] text-slate-300 hover:text-sky-300 hover:border-sky-500/50 transition-colors"
                              >
                                <Settings className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        ))}
                    </div>
                  </div>
                )}

                {/* Custom PineScript v5 Indicators Editor & Library */}
                {indicatorsTab === 'pine' && (
                  <div className="space-y-3 font-mono text-[11px]">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <div className="font-semibold text-emerald-300">My Scripts (PineScript v5)</div>
                        <div className="text-[9.5px] text-slate-400">
                          Write custom indicators plotted directly on this chart &amp; shared with the Auto Backtester.
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setPineEditorId(null);
                          setPineEditorName('');
                          setPineEditorCode(PINE_V5_TEMPLATES[0].code);
                          setPineEditorNotice(null);
                        }}
                        className="px-2 py-1 rounded border border-[#1e2736] bg-[#151b26] text-slate-200 hover:border-emerald-500/60 text-[10px]"
                      >
                        + New
                      </button>
                    </div>

                    {/* Starter Templates */}
                    <div className="flex flex-wrap items-center gap-1">
                      <span className="text-[9.5px] text-slate-500 mr-1">Templates:</span>
                      {PINE_V5_TEMPLATES.map((tpl) => (
                        <button
                          key={tpl.id}
                          type="button"
                          onClick={() => {
                            setPineEditorId(null);
                            setPineEditorName(tpl.name);
                            setPineEditorCode(tpl.code);
                            setPineEditorNotice(`Loaded template "${tpl.name}". Click Save & Add to Chart.`);
                          }}
                          className="px-1.5 py-0.5 rounded border border-[#1e2736] bg-[#0b0e14] text-[9.5px] text-sky-300 hover:border-sky-500/60"
                        >
                          {tpl.name}
                        </button>
                      ))}
                    </div>

                    {/* Editor */}
                    <div className="space-y-1.5">
                      <input
                        type="text"
                        value={pineEditorName}
                        onChange={(e) => setPineEditorName(e.target.value)}
                        placeholder="Script name (optional — reads indicator/strategy title)"
                        className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-200 placeholder:text-slate-500 text-[10.5px] focus:outline-none focus:border-emerald-500"
                      />
                      <textarea
                        value={pineEditorCode}
                        onChange={(e) => setPineEditorCode(e.target.value)}
                        rows={10}
                        spellCheck={false}
                        className="w-full p-2 rounded border border-[#1e2736] bg-[#090d14] text-emerald-200 text-[10.5px] leading-relaxed font-mono focus:outline-none focus:border-emerald-500 resize-y"
                        placeholder={`//@version=5\nindicator("My EMA", overlay=true)\ne = ta.ema(close, 21)\nplot(e, title="EMA 21", color=color.aqua)`}
                      />
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[9.5px] text-slate-500">
                          Supports ta.sma/ema/wma/rsi/atr/highest/lowest/stdev, crossover, vwap, net_gex, net_dex, call_wall, put_wall, gamma_flip, plot(), hline().
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            const trimmed = pineEditorCode.trim();
                            if (!trimmed) {
                              setPineEditorNotice('Enter PineScript v5 code first.');
                              return;
                            }
                            const header = parsePineHeader(trimmed);
                            const check = evaluatePineIndicator('preview', trimmed, indicatorSlice.slice(-120), {
                              netGex: liveGexContext.delayedWalls.netGex ?? 0,
                              netDex: liveGexContext.delayedWalls.netDex ?? 0,
                              callWall: liveGexContext.delayedWalls.cw,
                              putWall: liveGexContext.delayedWalls.pw,
                              gammaFlip: liveGexContext.delayedWalls.flip,
                            });
                            if (check.errors.length > 0) {
                              setPineEditorNotice(`Error: ${check.errors[0]}`);
                              return;
                            }
                            const id = pineEditorId ?? `pine_${Date.now()}`;
                            const entry: SavedPineIndicator = {
                              id,
                              name: pineEditorName.trim() || header.title,
                              code: trimmed,
                              enabled: true,
                              overlay: header.overlay,
                              updatedAt: Date.now(),
                            };
                            const next = pineEditorId
                              ? savedPineScripts.map((s) => (s.id === pineEditorId ? entry : s))
                              : [entry, ...savedPineScripts];
                            setSavedPineScripts(next);
                            savePineIndicators(next);
                            setPineEditorId(id);
                            setPineEditorNotice(
                              `Saved "${entry.name}" (${check.series.length} plot${check.series.length === 1 ? '' : 's'}${check.warnings.length ? `, ${check.warnings.length} note(s)` : ''}).`,
                            );
                          }}
                          className="shrink-0 px-3 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-white text-[10.5px] font-semibold"
                        >
                          {pineEditorId ? 'Update & Plot' : 'Save & Add to Chart'}
                        </button>
                      </div>
                      {pineEditorNotice && (
                        <div className="px-2 py-1 rounded border border-emerald-500/35 bg-emerald-500/10 text-emerald-200 text-[10px]">
                          {pineEditorNotice}
                        </div>
                      )}
                    </div>

                    {/* Saved Scripts Library */}
                    <div className="space-y-1 pt-2 border-t border-[#1e2736]">
                      <div className="text-[10px] uppercase tracking-wider text-slate-400">
                        Saved Scripts ({savedPineScripts.length})
                      </div>
                      {savedPineScripts.length === 0 ? (
                        <div className="text-[10px] text-slate-500 py-2">No custom scripts saved yet.</div>
                      ) : (
                        <div className="space-y-1 max-h-40 overflow-y-auto">
                          {savedPineScripts.map((sc) => (
                            <div
                              key={sc.id}
                              className="flex items-center justify-between gap-2 px-2 py-1.5 rounded border border-[#1e2736] bg-[#0b0e14]"
                            >
                              <label className="flex items-center gap-2 cursor-pointer min-w-0">
                                <input
                                  type="checkbox"
                                  checked={sc.enabled}
                                  onChange={() => {
                                    const next = savedPineScripts.map((x) =>
                                      x.id === sc.id ? { ...x, enabled: !x.enabled } : x,
                                    );
                                    setSavedPineScripts(next);
                                    savePineIndicators(next);
                                  }}
                                  className="accent-emerald-500 shrink-0"
                                />
                                <span className="truncate text-slate-200">{sc.name}</span>
                                <span className="text-[9px] text-slate-500 shrink-0">
                                  {sc.overlay ? 'overlay' : 'sub-pane'}
                                </span>
                              </label>
                              <div className="flex items-center gap-1 shrink-0">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setPineEditorId(sc.id);
                                    setPineEditorName(sc.name);
                                    setPineEditorCode(sc.code);
                                    setPineEditorNotice(null);
                                  }}
                                  className="px-1.5 py-0.5 rounded border border-[#1e2736] text-[9.5px] text-sky-300 hover:border-sky-500/60"
                                >
                                  Edit
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    const next = savedPineScripts.filter((x) => x.id !== sc.id);
                                    setSavedPineScripts(next);
                                    savePineIndicators(next);
                                    if (pineEditorId === sc.id) {
                                      setPineEditorId(null);
                                      setPineEditorName('');
                                    }
                                  }}
                                  className="px-1.5 py-0.5 rounded border border-[#1e2736] text-[9.5px] text-rose-400 hover:border-rose-500/60"
                                >
                                  Del
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* VWAP + Stdev Bands Settings */}
                {indicatorsTab === 'vwap' && (
                  <div className="space-y-3 font-mono text-[11px]">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-sky-300">VWAP + Stdev Bands</span>
                      <label className="flex items-center gap-1.5 cursor-pointer text-slate-200">
                        <input
                          type="checkbox"
                          checked={vwapCfg.enabled}
                          onChange={(e) => setVwapCfg((p) => ({ ...p, enabled: e.target.checked }))}
                          className="accent-sky-500"
                        />
                        <span>Enabled</span>
                      </label>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <label className="space-y-1">
                        <span className="block text-[10px] text-slate-400">Anchor Period</span>
                        <select
                          value={vwapCfg.anchor}
                          onChange={(e) => setVwapCfg((p) => ({ ...p, anchor: e.target.value as VwapIndicatorCfg['anchor'] }))}
                          className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-200"
                        >
                          <option value="session">Session (RTH/ETH)</option>
                          <option value="daily">Daily</option>
                          <option value="weekly">Weekly</option>
                          <option value="monthly">Monthly</option>
                        </select>
                      </label>
                      <label className="space-y-1">
                        <span className="block text-[10px] text-slate-400">Price Source</span>
                        <select
                          value={vwapCfg.source}
                          onChange={(e) => setVwapCfg((p) => ({ ...p, source: e.target.value as VwapIndicatorCfg['source'] }))}
                          className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-200"
                        >
                          <option value="hlc3">HLC/3 (Typical)</option>
                          <option value="ohlc4">OHLC/4</option>
                          <option value="hl2">HL/2</option>
                          <option value="close">Close</option>
                        </select>
                      </label>
                    </div>
                    <div className="flex items-center justify-between p-2 rounded border border-[#1e2736] bg-[#0c1018]">
                      <div className="flex items-center gap-2">
                        <span className="text-slate-300">VWAP Line Color</span>
                        <input
                          type="color"
                          value={vwapCfg.lineColor}
                          onChange={(e) => setVwapCfg((p) => ({ ...p, lineColor: e.target.value }))}
                          className="w-6 h-5 bg-transparent border-0 cursor-pointer"
                        />
                      </div>
                      <label className="flex items-center gap-1.5 cursor-pointer text-slate-300">
                        <input
                          type="checkbox"
                          checked={vwapCfg.fillBands}
                          onChange={(e) => setVwapCfg((p) => ({ ...p, fillBands: e.target.checked }))}
                          className="accent-sky-500"
                        />
                        <span>Fill Bands</span>
                      </label>
                      <label className="flex items-center gap-1.5 cursor-pointer text-slate-300">
                        <input
                          type="checkbox"
                          checked={vwapCfg.showHistoric}
                          onChange={(e) => setVwapCfg((p) => ({ ...p, showHistoric: e.target.checked }))}
                          className="accent-sky-500"
                        />
                        <span>Historic Sessions</span>
                      </label>
                    </div>
                    <div className="space-y-1.5">
                      <div className="text-[10px] text-slate-400 uppercase tracking-wider">Standard Deviation Bands</div>
                      {(
                        [
                          { key: 1 as const, label: 'Band #1', en: vwapCfg.band1Enabled, mult: vwapCfg.band1Mult, col: vwapCfg.band1Color },
                          { key: 2 as const, label: 'Band #2', en: vwapCfg.band2Enabled, mult: vwapCfg.band2Mult, col: vwapCfg.band2Color },
                          { key: 3 as const, label: 'Band #3', en: vwapCfg.band3Enabled, mult: vwapCfg.band3Mult, col: vwapCfg.band3Color },
                        ]
                      ).map((b) => (
                        <div key={b.key} className="flex items-center justify-between gap-2 p-2 rounded border border-[#1e2736] bg-[#0c1018]">
                          <label className="flex items-center gap-2 cursor-pointer text-slate-200">
                            <input
                              type="checkbox"
                              checked={b.en}
                              onChange={(e) => {
                                const v = e.target.checked;
                                setVwapCfg((p) =>
                                  b.key === 1 ? { ...p, band1Enabled: v } : b.key === 2 ? { ...p, band2Enabled: v } : { ...p, band3Enabled: v },
                                );
                              }}
                              className="accent-sky-500"
                            />
                            <span>{b.label}</span>
                          </label>
                          <div className="flex items-center gap-2">
                            <input
                              type="number"
                              step={0.25}
                              min={0.25}
                              max={6}
                              value={b.mult}
                              onChange={(e) => {
                                const val = Math.max(0.25, Math.min(6, Number(e.target.value) || 1));
                                setVwapCfg((p) =>
                                  b.key === 1 ? { ...p, band1Mult: val } : b.key === 2 ? { ...p, band2Mult: val } : { ...p, band3Mult: val },
                                );
                              }}
                              className="w-16 px-1.5 py-0.5 rounded border border-[#1e2736] bg-[#151b26] text-slate-100 text-right"
                            />
                            <span className="text-slate-400">σ</span>
                            <input
                              type="color"
                              value={b.col}
                              onChange={(e) => {
                                const val = e.target.value;
                                setVwapCfg((p) =>
                                  b.key === 1 ? { ...p, band1Color: val } : b.key === 2 ? { ...p, band2Color: val } : { ...p, band3Color: val },
                                );
                              }}
                              className="w-6 h-5 bg-transparent border-0 cursor-pointer"
                            />
                          </div>
                        </div>
                      ))}
                    </div>
                    <div className="pt-2 border-t border-[#1e2736] space-y-2">
                      <div className="text-[10px] text-slate-400 uppercase tracking-wider">Auto Swing AVWAP &amp; Band Labels</div>
                      <div className="grid grid-cols-2 gap-2">
                        <label className="flex items-center justify-between p-1.5 rounded border border-[#1e2736] bg-[#0c1018] cursor-pointer text-slate-200">
                          <span>Auto Swing High</span>
                          <input
                            type="checkbox"
                            checked={vwapCfg.autoSwingHigh}
                            onChange={(e) => setVwapCfg((p) => ({ ...p, autoSwingHigh: e.target.checked }))}
                            className="accent-rose-400"
                          />
                        </label>
                        <label className="flex items-center justify-between p-1.5 rounded border border-[#1e2736] bg-[#0c1018] cursor-pointer text-slate-200">
                          <span>Auto Swing Low</span>
                          <input
                            type="checkbox"
                            checked={vwapCfg.autoSwingLow}
                            onChange={(e) => setVwapCfg((p) => ({ ...p, autoSwingLow: e.target.checked }))}
                            className="accent-emerald-400"
                          />
                        </label>
                      </div>
                      <div className="flex items-center justify-between gap-2 p-2 rounded border border-[#1e2736] bg-[#0c1018]">
                        <label className="flex items-center gap-1.5 text-slate-300">
                          <span className="text-[10px]">Swing Pivot</span>
                          <input
                            type="number"
                            min={4}
                            max={40}
                            value={vwapCfg.swingLookback}
                            onChange={(e) =>
                              setVwapCfg((p) => ({ ...p, swingLookback: Math.max(4, Math.min(40, Number(e.target.value) || 12)) }))
                            }
                            className="w-14 px-1.5 py-0.5 rounded border border-[#1e2736] bg-[#151b26] text-slate-100 text-right"
                          />
                        </label>
                        <label className="flex items-center gap-1.5 cursor-pointer text-slate-200">
                          <input
                            type="checkbox"
                            checked={vwapCfg.showBandLabels}
                            onChange={(e) => setVwapCfg((p) => ({ ...p, showBandLabels: e.target.checked }))}
                            className="accent-sky-500"
                          />
                          <span>Show Band σ Labels</span>
                        </label>
                      </div>
                    </div>
                  </div>
                )}

                {/* HVN Levels Settings */}
                {indicatorsTab === 'hvn' && (
                  <div className="space-y-3 font-mono text-[11px]">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-emerald-300">HVN Levels</span>
                      <label className="flex items-center gap-1.5 cursor-pointer text-slate-200">
                        <input
                          type="checkbox"
                          checked={hvnCfg.enabled}
                          onChange={(e) => setHvnCfg((p) => ({ ...p, enabled: e.target.checked }))}
                          className="accent-emerald-500"
                        />
                        <span>Enabled</span>
                      </label>
                    </div>
                    <p className="text-[10px] text-slate-400 leading-relaxed font-sans">
                      Clusters imbalanced high-volume nodes across candles into clean supply and demand reaction zones when price returns to the level.
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                      <label className="space-y-1">
                        <span className="block text-[10px] text-slate-400">Min Node Imbalance %</span>
                        <input
                          type="number"
                          min={50}
                          max={95}
                          value={hvnCfg.minImbalancePct}
                          onChange={(e) =>
                            setHvnCfg((p) => ({ ...p, minImbalancePct: Math.max(50, Math.min(95, Number(e.target.value) || 55)) }))
                          }
                          className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-100"
                        />
                      </label>
                      <label className="space-y-1">
                        <span className="block text-[10px] text-slate-400">Max HVN Levels</span>
                        <input
                          type="number"
                          min={2}
                          max={40}
                          value={hvnCfg.maxZones}
                          onChange={(e) =>
                            setHvnCfg((p) => ({ ...p, maxZones: Math.max(2, Math.min(40, Number(e.target.value) || 14)) }))
                          }
                          className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-100"
                        />
                      </label>
                    </div>
                    <label className="block space-y-1">
                      <div className="flex items-center justify-between text-[10px] text-slate-400">
                        <span>Candle Volume Ratio Threshold</span>
                        <span className="text-slate-200">{hvnCfg.volRatioThreshold.toFixed(2)}x</span>
                      </div>
                      <input
                        type="range"
                        min={1.0}
                        max={3.0}
                        step={0.05}
                        value={hvnCfg.volRatioThreshold}
                        onChange={(e) => setHvnCfg((p) => ({ ...p, volRatioThreshold: Number(e.target.value) }))}
                        className="w-full accent-emerald-500"
                      />
                    </label>
                    <div className="space-y-1.5 pt-1 border-t border-[#1e2736]">
                      <label className="flex items-center justify-between cursor-pointer text-slate-200">
                        <span>Show Historic HVNs (Multi-Session)</span>
                        <input
                          type="checkbox"
                          checked={hvnCfg.showHistoric}
                          onChange={(e) => setHvnCfg((p) => ({ ...p, showHistoric: e.target.checked }))}
                          className="accent-emerald-500"
                        />
                      </label>
                      {hvnCfg.showHistoric && (
                        <label className="block space-y-1 pt-0.5">
                          <div className="flex items-center justify-between text-[10px] text-slate-400">
                            <span>Historic Lookback (Bars)</span>
                            <span className="text-slate-200">{hvnCfg.historicBars} bars</span>
                          </div>
                          <input
                            type="range"
                            min={40}
                            max={2500}
                            step={20}
                            value={hvnCfg.historicBars}
                            onChange={(e) => setHvnCfg((p) => ({ ...p, historicBars: Number(e.target.value) }))}
                            className="w-full accent-emerald-500"
                          />
                        </label>
                      )}
                      <label className="flex items-center justify-between cursor-pointer text-slate-200">
                        <span>Hide Mitigated Levels</span>
                        <input
                          type="checkbox"
                          checked={hvnCfg.hideMitigated}
                          onChange={(e) => setHvnCfg((p) => ({ ...p, hideMitigated: e.target.checked }))}
                          className="accent-emerald-500"
                        />
                      </label>
                      <label className="flex items-center justify-between cursor-pointer text-slate-200">
                        <span>Show Volume Labels</span>
                        <input
                          type="checkbox"
                          checked={hvnCfg.showBadges}
                          onChange={(e) => setHvnCfg((p) => ({ ...p, showBadges: e.target.checked }))}
                          className="accent-emerald-500"
                        />
                      </label>
                    </div>
                  </div>
                )}

                {/* Session Anchored Volume Profile & Fixed Range VP Settings */}
                {indicatorsTab === 'svp' && (
                  <div className="space-y-3 font-mono text-[11px]">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-amber-300">Session Anchored Volume Profile</span>
                      <label className="flex items-center gap-1.5 cursor-pointer text-slate-200">
                        <input
                          type="checkbox"
                          checked={anchoredVpCfg.enabled}
                          onChange={(e) => setAnchoredVpCfg((p) => ({ ...p, enabled: e.target.checked }))}
                          className="accent-amber-500"
                        />
                        <span>Enabled</span>
                      </label>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <label className="space-y-1">
                        <span className="block text-[10px] text-slate-400">Session Anchor</span>
                        <select
                          value={anchoredVpCfg.anchor}
                          onChange={(e) =>
                            setAnchoredVpCfg((p) => ({ ...p, anchor: e.target.value as AnchoredVpCfg['anchor'] }))
                          }
                          className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-200"
                        >
                          <option value="hourly">Hourly</option>
                          <option value="daily">Daily</option>
                          <option value="weekly">Weekly</option>
                          <option value="monthly">Monthly</option>
                        </select>
                      </label>
                      <label className="space-y-1">
                        <span className="block text-[10px] text-slate-400">Profile Bars (2–500)</span>
                        <input
                          type="number"
                          min={2}
                          max={500}
                          value={anchoredVpCfg.bars}
                          onChange={(e) =>
                            setAnchoredVpCfg((p) => ({
                              ...p,
                              bars: Math.max(2, Math.min(500, Math.round(Number(e.target.value) || 48))),
                            }))
                          }
                          className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-100 text-right"
                        />
                      </label>
                    </div>
                    <input
                      type="range"
                      min={2}
                      max={500}
                      value={anchoredVpCfg.bars}
                      onChange={(e) =>
                        setAnchoredVpCfg((p) => ({ ...p, bars: Math.max(2, Math.min(500, Number(e.target.value))) }))
                      }
                      className="w-full accent-amber-500"
                    />
                    <div className="grid grid-cols-2 gap-2">
                      <label className="space-y-1">
                        <span className="block text-[10px] text-slate-400">Value Area %</span>
                        <input
                          type="number"
                          min={50}
                          max={95}
                          value={anchoredVpCfg.vaPct}
                          onChange={(e) =>
                            setAnchoredVpCfg((p) => ({
                              ...p,
                              vaPct: Math.max(50, Math.min(95, Number(e.target.value) || 70)),
                            }))
                          }
                          className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-100 text-right"
                        />
                      </label>
                      <label className="space-y-1">
                        <span className="block text-[10px] text-slate-400">Width %</span>
                        <input
                          type="number"
                          min={10}
                          max={65}
                          value={anchoredVpCfg.widthPct}
                          onChange={(e) =>
                            setAnchoredVpCfg((p) => ({
                              ...p,
                              widthPct: Math.max(10, Math.min(65, Number(e.target.value) || 28)),
                            }))
                          }
                          className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-100 text-right"
                        />
                      </label>
                    </div>
                    <div className="flex items-center justify-between gap-2 p-2 rounded border border-[#1e2736] bg-[#0c1018]">
                      <label className="flex items-center gap-1.5 text-slate-300">
                        <span>VA</span>
                        <input
                          type="color"
                          value={anchoredVpCfg.vaColor}
                          onChange={(e) => setAnchoredVpCfg((p) => ({ ...p, vaColor: e.target.value }))}
                          className="w-6 h-5 bg-transparent border-0 cursor-pointer"
                        />
                      </label>
                      <label className="flex items-center gap-1.5 text-slate-300">
                        <span>POC</span>
                        <input
                          type="color"
                          value={anchoredVpCfg.pocColor}
                          onChange={(e) => setAnchoredVpCfg((p) => ({ ...p, pocColor: e.target.value }))}
                          className="w-6 h-5 bg-transparent border-0 cursor-pointer"
                        />
                      </label>
                      <label className="flex items-center gap-1 cursor-pointer text-slate-200">
                        <input
                          type="checkbox"
                          checked={anchoredVpCfg.showPoc}
                          onChange={(e) => setAnchoredVpCfg((p) => ({ ...p, showPoc: e.target.checked }))}
                          className="accent-amber-500"
                        />
                        <span>POC</span>
                      </label>
                      <label className="flex items-center gap-1 cursor-pointer text-slate-200">
                        <input
                          type="checkbox"
                          checked={anchoredVpCfg.showVaLines}
                          onChange={(e) => setAnchoredVpCfg((p) => ({ ...p, showVaLines: e.target.checked }))}
                          className="accent-sky-500"
                        />
                        <span>VA Lines</span>
                      </label>
                    </div>

                    {/* Fixed Range VP + Footprint Grid Controls */}
                    <div className="pt-2 border-t border-[#1e2736] space-y-2">
                      <div className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider">
                        Fixed Range VP &amp; Footprint Profile
                      </div>
                      <label className="flex items-center justify-between cursor-pointer text-slate-200">
                        <span>Fixed Range VP + Delta</span>
                        <input type="checkbox" checked={showLeftVp} onChange={(e) => setShowLeftVp(e.target.checked)} className="accent-sky-500" />
                      </label>
                      <label className="flex items-center justify-between cursor-pointer text-slate-200">
                        <span>Right TPO Profile</span>
                        <input type="checkbox" checked={showTpoCol} onChange={(e) => setShowTpoCol(e.target.checked)} className="accent-violet-500" />
                      </label>
                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <span className="block text-[10px] text-slate-400 mb-1">Price Tick Step</span>
                          <select
                            value={bucketStep}
                            onChange={(e) => onBucketStepChange(Number(e.target.value))}
                            className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-200"
                          >
                            {STEP_OPTIONS.map((opt) => (
                              <option key={opt.value} value={opt.value}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div>
                          <span className="block text-[10px] text-slate-400 mb-1">Min Cell Volume</span>
                          <select
                            value={[0, 10, 25, 50, 100, 250, 500, 1000, 10000, 50000].includes(minCellVol) ? minCellVol : -1}
                            onChange={(e) => {
                              const v = Number(e.target.value);
                              if (v >= 0) setMinCellVol(v);
                            }}
                            className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-200"
                          >
                            <option value={0}>All</option>
                            <option value={10}>10+</option>
                            <option value={25}>25+</option>
                            <option value={50}>50+</option>
                            <option value={100}>100+</option>
                            <option value={250}>250+</option>
                            <option value={500}>500+</option>
                            <option value={1000}>1k+</option>
                            <option value={10000}>10k+</option>
                            <option value={50000}>50k+</option>
                          </select>
                        </div>
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <label className="space-y-1">
                          <span className="block text-[10px] text-slate-400">Node Coloring Mode</span>
                          <select
                            value={anchoredVpCfg.nodeColorMode}
                            onChange={(e) =>
                              setAnchoredVpCfg((p) => ({
                                ...p,
                                nodeColorMode: e.target.value as AnchoredVpCfg['nodeColorMode'],
                              }))
                            }
                            className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-200"
                          >
                            <option value="total">Total Volume</option>
                            <option value="bid_ask">Bid / Ask Split</option>
                            <option value="delta">Net Delta</option>
                          </select>
                        </label>
                        <label className="flex items-center justify-between px-2 py-1 mt-4 rounded border border-[#1e2736] bg-[#0c1018] cursor-pointer text-slate-200">
                          <span>Developing VA</span>
                          <input
                            type="checkbox"
                            checked={anchoredVpCfg.showDevelopingVa}
                            onChange={(e) => setAnchoredVpCfg((p) => ({ ...p, showDevelopingVa: e.target.checked }))}
                            className="accent-sky-500"
                          />
                        </label>
                      </div>

                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setDraftVpRange(null);
                            setShowLeftVp(true);
                            setActiveTool('vp_range');
                            setSettingsOpen(false);
                          }}
                          className="flex-1 px-2 py-1 rounded border border-sky-500/50 bg-sky-500/15 text-sky-300 hover:bg-sky-500/25 font-semibold"
                        >
                          {fixedVpRange ? 'Redraw Fixed VP' : 'Draw Fixed Range VP'}
                        </button>
                        {fixedVpRange && (
                          <button
                            type="button"
                            onClick={() => {
                              setFixedVpRange(null);
                              setDraftVpRange(null);
                            }}
                            className="px-2 py-1 rounded border border-rose-500/40 bg-rose-500/10 text-rose-300 hover:bg-rose-500/20"
                          >
                            Clear
                          </button>
                        )}
                      </div>

                      {fixedVpRange && (
                        <div className="flex items-center gap-1.5 pt-1">
                          <input
                            type="text"
                            value={snapshotNameDraft}
                            onChange={(e) => setSnapshotNameDraft(e.target.value)}
                            placeholder="Snapshot name (e.g. NY AM)..."
                            className="flex-1 min-w-0 px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-200 text-[10px]"
                          />
                          <button
                            type="button"
                            onClick={() => {
                              const name = snapshotNameDraft.trim() || `VP ${vpSnapshots.length + 1}`;
                              setVpSnapshots((prev) => [
                                ...prev,
                                {
                                  id: `vps-${Date.now()}`,
                                  name,
                                  t1: Math.min(fixedVpRange.t1, fixedVpRange.t2),
                                  t2: Math.max(fixedVpRange.t1, fixedVpRange.t2),
                                  visible: true,
                                  color: anchoredVpCfg.vaColor,
                                },
                              ]);
                              setSnapshotNameDraft('');
                            }}
                            className="px-2 py-1 rounded bg-amber-600/80 hover:bg-amber-600 text-white text-[10px] font-semibold"
                          >
                            Save VP
                          </button>
                        </div>
                      )}

                      {vpSnapshots.length > 0 && (
                        <div className="space-y-1 pt-1">
                          <div className="text-[10px] text-slate-400">Saved VP Snapshots</div>
                          <div className="max-h-24 overflow-y-auto space-y-1">
                            {vpSnapshots.map((snap) => (
                              <div key={snap.id} className="flex items-center justify-between gap-2 px-2 py-1 rounded border border-[#1e2736] bg-[#0c1018] text-[10px]">
                                <span className="truncate text-slate-200">{snap.name}</span>
                                <div className="flex items-center gap-1 shrink-0">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setVpSnapshots((prev) =>
                                        prev.map((s) => (s.id === snap.id ? { ...s, visible: !s.visible } : s)),
                                      )
                                    }
                                    className="p-0.5 text-slate-400 hover:text-white"
                                  >
                                    {snap.visible ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setVpSnapshots((prev) => prev.filter((s) => s.id !== snap.id))}
                                    className="p-0.5 text-slate-400 hover:text-rose-400"
                                  >
                                    <Trash2 className="w-3 h-3" />
                                  </button>
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* Composite Multi-Day VP Settings */}
                {indicatorsTab === 'composite_vp' && (
                  <div className="space-y-3 font-mono text-[11px]">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-indigo-300">Composite Multi-Day VP</span>
                      <label className="flex items-center gap-1.5 cursor-pointer text-slate-200">
                        <input
                          type="checkbox"
                          checked={compositeVpCfg.enabled}
                          onChange={(e) => setCompositeVpCfg((p) => ({ ...p, enabled: e.target.checked }))}
                          className="accent-indigo-500"
                        />
                        <span>Enabled</span>
                      </label>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <label className="space-y-1">
                        <span className="block text-[10px] text-slate-400">Lookback Days</span>
                        <input
                          type="number"
                          min={2}
                          max={30}
                          value={compositeVpCfg.lookbackDays}
                          onChange={(e) =>
                            setCompositeVpCfg((p) => ({ ...p, lookbackDays: Math.max(2, Math.min(30, Number(e.target.value) || 5)) }))
                          }
                          className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-100 text-right"
                        />
                      </label>
                      <label className="space-y-1">
                        <span className="block text-[10px] text-slate-400">Value Area %</span>
                        <input
                          type="number"
                          min={50}
                          max={95}
                          value={compositeVpCfg.vaPct}
                          onChange={(e) =>
                            setCompositeVpCfg((p) => ({ ...p, vaPct: Math.max(50, Math.min(95, Number(e.target.value) || 70)) }))
                          }
                          className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-100 text-right"
                        />
                      </label>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <label className="space-y-1">
                        <span className="block text-[10px] text-slate-400">Node Coloring</span>
                        <select
                          value={compositeVpCfg.nodeColorMode}
                          onChange={(e) =>
                            setCompositeVpCfg((p) => ({
                              ...p,
                              nodeColorMode: e.target.value as CompositeVpCfg['nodeColorMode'],
                            }))
                          }
                          className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-200"
                        >
                          <option value="total">Total Volume</option>
                          <option value="bid_ask">Bid / Ask Split</option>
                          <option value="delta">Net Delta</option>
                        </select>
                      </label>
                      <label className="space-y-1">
                        <span className="block text-[10px] text-slate-400">Profile Width (px)</span>
                        <input
                          type="number"
                          min={40}
                          max={180}
                          value={compositeVpCfg.widthPx}
                          onChange={(e) =>
                            setCompositeVpCfg((p) => ({ ...p, widthPx: Math.max(40, Math.min(180, Number(e.target.value) || 92)) }))
                          }
                          className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-100 text-right"
                        />
                      </label>
                    </div>
                    <div className="flex items-center justify-between p-2 rounded border border-[#1e2736] bg-[#0c1018]">
                      <label className="flex items-center gap-1.5 text-slate-300">
                        <span>VA</span>
                        <input
                          type="color"
                          value={compositeVpCfg.vaColor}
                          onChange={(e) => setCompositeVpCfg((p) => ({ ...p, vaColor: e.target.value }))}
                          className="w-6 h-5 bg-transparent border-0 cursor-pointer"
                        />
                      </label>
                      <label className="flex items-center gap-1.5 text-slate-300">
                        <span>POC</span>
                        <input
                          type="color"
                          value={compositeVpCfg.pocColor}
                          onChange={(e) => setCompositeVpCfg((p) => ({ ...p, pocColor: e.target.value }))}
                          className="w-6 h-5 bg-transparent border-0 cursor-pointer"
                        />
                      </label>
                      <label className="flex items-center gap-1 cursor-pointer text-slate-200">
                        <input
                          type="checkbox"
                          checked={compositeVpCfg.showPoc}
                          onChange={(e) => setCompositeVpCfg((p) => ({ ...p, showPoc: e.target.checked }))}
                          className="accent-amber-500"
                        />
                        <span>POC</span>
                      </label>
                      <label className="flex items-center gap-1 cursor-pointer text-slate-200">
                        <input
                          type="checkbox"
                          checked={compositeVpCfg.showVaLines}
                          onChange={(e) => setCompositeVpCfg((p) => ({ ...p, showVaLines: e.target.checked }))}
                          className="accent-indigo-500"
                        />
                        <span>VA Lines</span>
                      </label>
                    </div>
                  </div>
                )}

                {/* Simple TPO Profile Settings */}
                {indicatorsTab === 'tpo' && (
                  <div className="space-y-3 font-mono text-[11px]">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-violet-300">Simple TPO Profile</span>
                      <label className="flex items-center gap-1.5 cursor-pointer text-slate-200">
                        <input
                          type="checkbox"
                          checked={simpleTpoCfg.enabled}
                          onChange={(e) => setSimpleTpoCfg((p) => ({ ...p, enabled: e.target.checked }))}
                          className="accent-violet-500"
                        />
                        <span>Enabled</span>
                      </label>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <label className="space-y-1">
                        <span className="block text-[10px] text-slate-400">Anchor</span>
                        <select
                          value={simpleTpoCfg.anchor}
                          onChange={(e) =>
                            setSimpleTpoCfg((p) => ({ ...p, anchor: e.target.value as SimpleTpoCfg['anchor'] }))
                          }
                          className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-200"
                        >
                          <option value="daily">Daily</option>
                          <option value="session">RTH / ETH Session</option>
                        </select>
                      </label>
                      <label className="space-y-1">
                        <span className="block text-[10px] text-slate-400">Block Period</span>
                        <select
                          value={simpleTpoCfg.blockMinutes}
                          onChange={(e) => setSimpleTpoCfg((p) => ({ ...p, blockMinutes: Number(e.target.value) || 30 }))}
                          className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-200"
                        >
                          <option value={15}>15m</option>
                          <option value={30}>30m</option>
                          <option value={60}>60m</option>
                        </select>
                      </label>
                    </div>
                    <label className="block space-y-1">
                      <div className="flex justify-between text-[10px] text-slate-400">
                        <span>TPO Opacity</span>
                        <span className="text-slate-200">{Math.round(simpleTpoCfg.opacity * 100)}%</span>
                      </div>
                      <input
                        type="range"
                        min={0.2}
                        max={1}
                        step={0.05}
                        value={simpleTpoCfg.opacity}
                        onChange={(e) => setSimpleTpoCfg((p) => ({ ...p, opacity: Number(e.target.value) }))}
                        className="w-full accent-violet-500"
                      />
                    </label>
                    <div className="flex items-center justify-between p-2 rounded border border-[#1e2736] bg-[#0c1018]">
                      <label className="flex items-center gap-1.5 text-slate-300">
                        <span>Fill</span>
                        <input
                          type="color"
                          value={simpleTpoCfg.color}
                          onChange={(e) => setSimpleTpoCfg((p) => ({ ...p, color: e.target.value }))}
                          className="w-6 h-5 bg-transparent border-0 cursor-pointer"
                        />
                      </label>
                      <label className="flex items-center gap-1.5 text-slate-300">
                        <span>POC</span>
                        <input
                          type="color"
                          value={simpleTpoCfg.pocColor}
                          onChange={(e) => setSimpleTpoCfg((p) => ({ ...p, pocColor: e.target.value }))}
                          className="w-6 h-5 bg-transparent border-0 cursor-pointer"
                        />
                      </label>
                      <label className="flex items-center gap-1 cursor-pointer text-slate-200">
                        <input
                          type="checkbox"
                          checked={simpleTpoCfg.showPoc}
                          onChange={(e) => setSimpleTpoCfg((p) => ({ ...p, showPoc: e.target.checked }))}
                          className="accent-amber-500"
                        />
                        <span>POC</span>
                      </label>
                      <label className="flex items-center gap-1 cursor-pointer text-slate-200">
                        <input
                          type="checkbox"
                          checked={simpleTpoCfg.showVa}
                          onChange={(e) => setSimpleTpoCfg((p) => ({ ...p, showVa: e.target.checked }))}
                          className="accent-violet-500"
                        />
                        <span>VA</span>
                      </label>
                    </div>
                  </div>
                )}

                {/* Delta Flip / Zero-Cross Indicator Settings */}
                {indicatorsTab === 'delta_flip' && (
                  <div className="space-y-3 font-mono text-[11px]">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-emerald-300">Delta Flip / Zero-Cross</span>
                      <label className="flex items-center gap-1.5 cursor-pointer text-slate-200">
                        <input
                          type="checkbox"
                          checked={deltaFlipCfg.enabled}
                          onChange={(e) => setDeltaFlipCfg((p) => ({ ...p, enabled: e.target.checked }))}
                          className="accent-emerald-500"
                        />
                        <span>Enabled</span>
                      </label>
                    </div>
                    <label className="block space-y-1">
                      <span className="block text-[10px] text-slate-400">Min Delta Magnitude Threshold</span>
                      <input
                        type="number"
                        min={1}
                        max={5000}
                        value={deltaFlipCfg.minDeltaMag}
                        onChange={(e) =>
                          setDeltaFlipCfg((p) => ({ ...p, minDeltaMag: Math.max(1, Number(e.target.value) || 25) }))
                        }
                        className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-100 text-right"
                      />
                    </label>
                    <div className="flex items-center justify-between p-2 rounded border border-[#1e2736] bg-[#0c1018]">
                      <label className="flex items-center gap-1.5 text-slate-300">
                        <span>Bull Flip</span>
                        <input
                          type="color"
                          value={deltaFlipCfg.bullColor}
                          onChange={(e) => setDeltaFlipCfg((p) => ({ ...p, bullColor: e.target.value }))}
                          className="w-6 h-5 bg-transparent border-0 cursor-pointer"
                        />
                      </label>
                      <label className="flex items-center gap-1.5 text-slate-300">
                        <span>Bear Flip</span>
                        <input
                          type="color"
                          value={deltaFlipCfg.bearColor}
                          onChange={(e) => setDeltaFlipCfg((p) => ({ ...p, bearColor: e.target.value }))}
                          className="w-6 h-5 bg-transparent border-0 cursor-pointer"
                        />
                      </label>
                      <label className="flex items-center gap-1 cursor-pointer text-slate-200">
                        <input
                          type="checkbox"
                          checked={deltaFlipCfg.showLabels}
                          onChange={(e) => setDeltaFlipCfg((p) => ({ ...p, showLabels: e.target.checked }))}
                          className="accent-emerald-500"
                        />
                        <span>Labels</span>
                      </label>
                    </div>
                  </div>
                )}

                {/* Poor High / Poor Low Settings */}
                {indicatorsTab === 'poor_hl' && (
                  <div className="space-y-3 font-mono text-[11px]">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-amber-300">Poor High / Poor Low</span>
                      <label className="flex items-center gap-1.5 cursor-pointer text-slate-200">
                        <input
                          type="checkbox"
                          checked={poorHlCfg.enabled}
                          onChange={(e) => setPoorHlCfg((p) => ({ ...p, enabled: e.target.checked }))}
                          className="accent-amber-500"
                        />
                        <span>Enabled</span>
                      </label>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <label className="space-y-1">
                        <span className="block text-[10px] text-slate-400">Match Tolerance (Ticks)</span>
                        <input
                          type="number"
                          min={0}
                          max={20}
                          value={poorHlCfg.toleranceTicks}
                          onChange={(e) =>
                            setPoorHlCfg((p) => ({ ...p, toleranceTicks: Math.max(0, Math.min(20, Number(e.target.value) || 0)) }))
                          }
                          className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-100 text-right"
                        />
                      </label>
                      <label className="flex items-center justify-between px-2 py-1 mt-4 rounded border border-[#1e2736] bg-[#0c1018] cursor-pointer text-slate-200">
                        <span>Hide Mitigated</span>
                        <input
                          type="checkbox"
                          checked={poorHlCfg.hideMitigated}
                          onChange={(e) => setPoorHlCfg((p) => ({ ...p, hideMitigated: e.target.checked }))}
                          className="accent-amber-500"
                        />
                      </label>
                    </div>
                    <div className="flex items-center justify-between p-2 rounded border border-[#1e2736] bg-[#0c1018]">
                      <label className="flex items-center gap-1.5 text-slate-300">
                        <span>Poor High</span>
                        <input
                          type="color"
                          value={poorHlCfg.highColor}
                          onChange={(e) => setPoorHlCfg((p) => ({ ...p, highColor: e.target.value }))}
                          className="w-6 h-5 bg-transparent border-0 cursor-pointer"
                        />
                      </label>
                      <label className="flex items-center gap-1.5 text-slate-300">
                        <span>Poor Low</span>
                        <input
                          type="color"
                          value={poorHlCfg.lowColor}
                          onChange={(e) => setPoorHlCfg((p) => ({ ...p, lowColor: e.target.value }))}
                          className="w-6 h-5 bg-transparent border-0 cursor-pointer"
                        />
                      </label>
                    </div>
                  </div>
                )}

                {/* Opening Range Breakout (ORB) Settings */}
                {indicatorsTab === 'orb' && (
                  <div className="space-y-3 font-mono text-[11px]">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-sky-300">Opening Range Breakout (ORB)</span>
                      <label className="flex items-center gap-1.5 cursor-pointer text-slate-200">
                        <input
                          type="checkbox"
                          checked={orbCfg.enabled}
                          onChange={(e) => setOrbCfg((p) => ({ ...p, enabled: e.target.checked }))}
                          className="accent-sky-500"
                        />
                        <span>Enabled</span>
                      </label>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <label className="space-y-1">
                        <span className="block text-[10px] text-slate-400">RTH Window (from 09:30 ET)</span>
                        <select
                          value={orbCfg.durationMins}
                          onChange={(e) =>
                            setOrbCfg((p) => ({ ...p, durationMins: Number(e.target.value) as OrbCfg['durationMins'] }))
                          }
                          className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-200"
                        >
                          <option value={5}>5 Minutes</option>
                          <option value={15}>15 Minutes</option>
                          <option value={30}>30 Minutes</option>
                          <option value={60}>60 Minutes</option>
                        </select>
                      </label>
                      <label className="flex items-center justify-between px-2 py-1 mt-4 rounded border border-[#1e2736] bg-[#0c1018] cursor-pointer text-slate-200">
                        <span>Box Color</span>
                        <input
                          type="color"
                          value={orbCfg.boxColor}
                          onChange={(e) => setOrbCfg((p) => ({ ...p, boxColor: e.target.value }))}
                          className="w-6 h-5 bg-transparent border-0 cursor-pointer"
                        />
                      </label>
                    </div>
                    <div className="space-y-1.5 pt-1 border-t border-[#1e2736]">
                      <label className="flex items-center justify-between cursor-pointer text-slate-200">
                        <span>Show ORB Midpoint (50%)</span>
                        <input
                          type="checkbox"
                          checked={orbCfg.showMid}
                          onChange={(e) => setOrbCfg((p) => ({ ...p, showMid: e.target.checked }))}
                          className="accent-sky-500"
                        />
                      </label>
                      <label className="flex items-center justify-between cursor-pointer text-slate-200">
                        <span>Show 1.5x / 2.0x Expansion Targets</span>
                        <input
                          type="checkbox"
                          checked={orbCfg.showTargets}
                          onChange={(e) => setOrbCfg((p) => ({ ...p, showTargets: e.target.checked }))}
                          className="accent-sky-500"
                        />
                      </label>
                      <label className="flex items-center justify-between cursor-pointer text-slate-200">
                        <span>Show Historic Sessions</span>
                        <input
                          type="checkbox"
                          checked={orbCfg.showHistoric}
                          onChange={(e) => setOrbCfg((p) => ({ ...p, showHistoric: e.target.checked }))}
                          className="accent-sky-500"
                        />
                      </label>
                    </div>
                  </div>
                )}

                {/* #4 Session Levels Settings */}
                {indicatorsTab === 'levels' && (
                  <div className="space-y-3 font-mono text-[11px]">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-yellow-300">Institutional Session Levels</span>
                      <label className="flex items-center gap-1.5 cursor-pointer text-slate-200">
                        <input
                          type="checkbox"
                          checked={sessionLevelsCfg.enabled}
                          onChange={(e) => setSessionLevelsCfg((p) => ({ ...p, enabled: e.target.checked }))}
                          className="accent-yellow-500"
                        />
                        <span>Enabled</span>
                      </label>
                    </div>
                    <div className="space-y-1.5 pt-1 border-t border-[#1e2736]">
                      {(
                        [
                          { k: 'showNakedPocs', label: 'Unmitigated Naked POCs (nPOC)' },
                          { k: 'showDevelopingVa', label: 'Developing Value Area (dPOC / dVAH / dVAL)' },
                          { k: 'showPriorDay', label: 'Prior Day High / Low / Close (PDH / PDL / PDC)' },
                          { k: 'showOvernight', label: 'Overnight Globex H/L (ONH / ONL · 18:00–09:30 ET)' },
                          { k: 'showInitialBalance', label: 'Initial Balance H/L (IBH / IBL · 09:30–10:30 ET)' },
                          { k: 'showHistoric', label: 'Historic Sessions & Mitigated Levels' },
                        ] as const
                      ).map((row) => (
                        <label key={row.k} className="flex items-center justify-between cursor-pointer text-slate-200">
                          <span>{row.label}</span>
                          <input
                            type="checkbox"
                            checked={sessionLevelsCfg[row.k]}
                            onChange={(e) => setSessionLevelsCfg((p) => ({ ...p, [row.k]: e.target.checked }))}
                            className="accent-yellow-500"
                          />
                        </label>
                      ))}
                    </div>
                  </div>
                )}

                {/* GEX & DEX Indicator Settings (Butterfly Slots, Appearance, Expiry, Levels, Thresholds, Live Readout) */}
                {indicatorsTab === 'gex' && (() => {
                  const zoneRows = [
                    ...(effectiveShowGex ? sideProfiles.gexOnlyZones.map((z) => ({ ...z, zType: 'GEX' as const })) : []),
                    ...(effectiveShowDex ? sideProfiles.dexOnlyZones.map((z) => ({ ...z, zType: 'DEX' as const })) : []),
                  ];
                  const st = hasButterflySync ? liveGexContext.allStaticWalls : liveGexContext.staticWalls;
                  const dl = hasButterflySync ? liveGexContext.allDelayedWalls : liveGexContext.delayedWalls;
                  const findPeakDex = (rows: GexStrikeRow[], sign: 1 | -1) => {
                    let best: GexStrikeRow | null = null;
                    for (const r of rows) {
                      if (!Number.isFinite(r.dex)) continue;
                      if (sign > 0) {
                        if (r.dex > 0 && (!best || r.dex > best.dex)) best = r;
                      } else {
                        if (r.dex < 0 && (!best || r.dex < best.dex)) best = r;
                      }
                    }
                    return best;
                  };
                  const stDexPos = effectiveDexDaily ? findPeakDex(liveGexContext.allStaticRows, 1) : null;
                  const stDexNeg = effectiveDexDaily ? findPeakDex(liveGexContext.allStaticRows, -1) : null;
                  const dlDexPos = effectiveDex15m ? findPeakDex(liveGexContext.allDelayedRows, 1) : null;
                  const dlDexNeg = effectiveDex15m ? findPeakDex(liveGexContext.allDelayedRows, -1) : null;
                  const activeDailyCard = effectiveGexDaily || effectiveDexDaily;
                  const active15mCard = effectiveGex15m || effectiveDex15m;
                  const bothEmpty = Boolean(
                    activeButterflyPair &&
                      activeButterflyPair[0] === 'none' &&
                      activeButterflyPair[1] === 'none' &&
                      activeButterflyPair[2] === 'none',
                  );
                  return (
                    <div className="space-y-3 font-mono text-[11px]">
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-emerald-400">GEX &amp; DEX Settings</span>
                        <label className="flex items-center gap-1.5 cursor-pointer text-slate-200">
                          <input
                            type="checkbox"
                            checked={gexVisible}
                            onChange={(e) => setGexVisible(e.target.checked)}
                            className="accent-emerald-500"
                          />
                          <span>Enabled</span>
                        </label>
                      </div>

                      {/* Butterfly Cloud Slots (0, 1, or 2 — includes Empty) */}
                      <div className="space-y-1.5 p-2 rounded border border-[#1e2736] bg-[#0b0e14]">
                        <span className="block text-[10px] text-slate-400 uppercase tracking-wider">
                          Butterfly Clouds
                        </span>
                        <ButterflyCloudSelectorInline
                          value={activeButterflyPair}
                          onChange={(next) => {
                            setShowGexDeltaCol(true);
                            handleButterflyPairChange(next);
                          }}
                        />
                        <div className="text-[9.5px] text-slate-500 leading-snug pt-0.5">
                          {bothEmpty
                            ? 'Both wings empty — no butterfly clouds or GEX/DEX lines are drawn.'
                            : 'Chart lines, axis price flags, and live readouts strictly match the active wing(s).'}
                        </div>
                      </div>

                      {/* Expiry Filter */}
                      {onGexExpiryChange && (
                        <div className="space-y-1">
                          <span className="block text-[10px] text-slate-400 uppercase tracking-wider">Options Expiry</span>
                          <div className="grid grid-cols-3 rounded border border-[#1e2736] bg-[#0b0e14] overflow-hidden">
                            {(
                              [
                                { id: 'all', label: 'All Exp' },
                                { id: '0dte', label: '0DTE' },
                                { id: 'weekly', label: 'Weekly' },
                              ] as const
                            ).map((opt, idx) => (
                              <button
                                key={opt.id}
                                type="button"
                                onClick={() => onGexExpiryChange(opt.id)}
                                className={`py-1.5 transition-colors ${idx > 0 ? 'border-l border-[#1e2736]' : ''} ${
                                  gexExpiry === opt.id
                                    ? 'bg-sky-600/90 text-white font-semibold'
                                    : 'text-slate-400 hover:text-slate-200'
                                }`}
                              >
                                {opt.label}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* Selective Level Filter */}
                      <div className="space-y-1.5 p-2 rounded border border-[#1e2736] bg-[#0b0e14]">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[10px] text-slate-400 uppercase tracking-wider">Lines to Display</span>
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() =>
                                setGexLevelFilter({
                                  showCw: true,
                                  showPw: true,
                                  showFlip: true,
                                  showGexPos: true,
                                  showGexNeg: true,
                                  showDexPos: true,
                                  showDexNeg: true,
                                  ranks: [1, 2, 3, 4, 5, 6, 7],
                                  hiddenStrikes: [],
                                })
                              }
                              className="px-1.5 py-0.5 rounded border border-[#1e2736] text-[9.5px] text-slate-300 hover:text-white hover:border-emerald-500/60"
                            >
                              All
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setGexLevelFilter((p) => ({
                                  ...p,
                                  showCw: true,
                                  showPw: true,
                                  showFlip: true,
                                  showGexPos: true,
                                  showGexNeg: true,
                                  showDexPos: true,
                                  showDexNeg: true,
                                  ranks: [1, 2, 3],
                                }))
                              }
                              className="px-1.5 py-0.5 rounded border border-[#1e2736] text-[9.5px] text-slate-300 hover:text-white hover:border-emerald-500/60"
                            >
                              Top 3
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setGexLevelFilter((p) => ({
                                  ...p,
                                  showCw: true,
                                  showPw: true,
                                  showFlip: true,
                                  showGexPos: false,
                                  showGexNeg: false,
                                  showDexPos: false,
                                  showDexNeg: false,
                                }))
                              }
                              className="px-1.5 py-0.5 rounded border border-[#1e2736] text-[9.5px] text-slate-300 hover:text-white hover:border-amber-500/60"
                            >
                              Walls Only
                            </button>
                          </div>
                        </div>
                        <div className="grid grid-cols-7 gap-1">
                          {(
                            [
                              { key: 'showCw', lbl: 'CW', active: 'border-emerald-500/70 bg-emerald-500/20 text-emerald-200' },
                              { key: 'showPw', lbl: 'PW', active: 'border-rose-500/70 bg-rose-500/20 text-rose-200' },
                              { key: 'showFlip', lbl: 'FLIP', active: 'border-amber-500/70 bg-amber-500/20 text-amber-200' },
                              { key: 'showGexPos', lbl: '+GEX', active: 'border-emerald-500/60 bg-emerald-500/15 text-emerald-300' },
                              { key: 'showGexNeg', lbl: '-GEX', active: 'border-rose-500/60 bg-rose-500/15 text-rose-300' },
                              { key: 'showDexPos', lbl: '+DEX', active: 'border-sky-500/60 bg-sky-500/15 text-sky-300' },
                              { key: 'showDexNeg', lbl: '-DEX', active: 'border-violet-500/60 bg-violet-500/15 text-violet-300' },
                            ] as const
                          ).map((item) => {
                            const on = gexLevelFilter[item.key];
                            return (
                              <button
                                key={item.key}
                                type="button"
                                onClick={() => setGexLevelFilter((p) => ({ ...p, [item.key]: !p[item.key] }))}
                                className={`py-1 rounded border text-[9px] font-semibold transition-colors ${
                                  on ? item.active : 'border-[#1e2736] text-slate-500 hover:text-slate-300'
                                }`}
                              >
                                {item.lbl}
                              </button>
                            );
                          })}
                        </div>
                        <div className="flex items-center gap-1">
                          <span className="text-[9.5px] text-slate-500 pr-0.5 shrink-0">Rank:</span>
                          {([1, 2, 3, 4, 5, 6, 7] as const).map((rk) => {
                            const on = gexLevelFilter.ranks.includes(rk);
                            return (
                              <button
                                key={rk}
                                type="button"
                                onClick={() =>
                                  setGexLevelFilter((p) => ({
                                    ...p,
                                    ranks: p.ranks.includes(rk) ? p.ranks.filter((x) => x !== rk) : [...p.ranks, rk].sort((a, b) => a - b),
                                  }))
                                }
                                className={`flex-1 py-0.5 rounded border text-[9.5px] transition-colors ${
                                  on
                                    ? 'border-emerald-500/60 bg-emerald-500/20 text-emerald-200 font-semibold'
                                    : 'border-[#1e2736] text-slate-500 hover:text-slate-300'
                                }`}
                              >
                                {rk === 7 ? '#7+' : `#${rk}`}
                              </button>
                            );
                          })}
                        </div>
                        {(() => {
                          const strikeMap = new Map<number, { strike: number; absTotal: number; tag: string; isPosGex: boolean; isDexOnly: boolean }>();
                          const addRows = (rows: typeof sideProfiles.allGexDailyRows, metric: 'gex' | 'dex') => {
                            for (const e of rows) {
                              const prev = strikeMap.get(e.row.nq_strike);
                              const mag = Math.abs(metric === 'gex' ? e.row.gex : e.row.dex);
                              const tag = metric === 'gex' && e.isCw ? 'CW' : metric === 'gex' && e.isPw ? 'PW' : `#${e.rank}`;
                              if (!prev) {
                                strikeMap.set(e.row.nq_strike, {
                                  strike: e.row.nq_strike,
                                  absTotal: mag,
                                  tag,
                                  isPosGex: metric === 'gex' ? e.row.gex >= 0 : e.row.dex >= 0,
                                  isDexOnly: metric === 'dex',
                                });
                              } else {
                                prev.absTotal += mag;
                                if (metric === 'gex') {
                                  prev.isDexOnly = false;
                                  prev.isPosGex = e.row.gex >= 0;
                                  if (e.isCw) prev.tag = 'CW';
                                  else if (e.isPw && prev.tag !== 'CW') prev.tag = 'PW';
                                }
                              }
                            }
                          };
                          if (effectiveGexDaily) addRows(sideProfiles.allGexDailyRows, 'gex');
                          if (effectiveGex15m) addRows(sideProfiles.allGex15mRows, 'gex');
                          if (effectiveDexDaily) addRows(sideProfiles.allDexDailyRows, 'dex');
                          if (effectiveDex15m) addRows(sideProfiles.allDex15mRows, 'dex');
                          const topStrikes = [...strikeMap.values()].sort((a, b) => b.absTotal - a.absTotal).slice(0, 12);
                          if (!topStrikes.length) return null;
                          const tol = Math.max(sideProfiles.gexStrikeStep * 0.15, 0.05);
                          return (
                            <div className="space-y-1 pt-1 border-t border-[#1e2736]/80">
                              <div className="flex items-center justify-between">
                                <span className="text-[9.5px] text-slate-500">Toggle Individual Strikes</span>
                                {gexLevelFilter.hiddenStrikes.length > 0 && (
                                  <button
                                    type="button"
                                    onClick={() => setGexLevelFilter((p) => ({ ...p, hiddenStrikes: [] }))}
                                    className="text-[9px] text-emerald-400 hover:underline"
                                  >
                                    Show all ({gexLevelFilter.hiddenStrikes.length} hidden)
                                  </button>
                                )}
                              </div>
                              <div className="flex flex-wrap gap-1 max-h-20 overflow-y-auto">
                                {topStrikes.map((stItem) => {
                                  const isHidden = gexLevelFilter.hiddenStrikes.some((hs) => Math.abs(hs - stItem.strike) <= tol);
                                  return (
                                    <button
                                      key={stItem.strike}
                                      type="button"
                                      onClick={() =>
                                        setGexLevelFilter((p) => {
                                          const exists = p.hiddenStrikes.some((hs) => Math.abs(hs - stItem.strike) <= tol);
                                          return {
                                            ...p,
                                            hiddenStrikes: exists
                                              ? p.hiddenStrikes.filter((hs) => Math.abs(hs - stItem.strike) > tol)
                                              : [...p.hiddenStrikes, stItem.strike],
                                          };
                                        })
                                      }
                                      className={`px-1.5 py-0.5 rounded border text-[9px] font-mono transition-colors ${
                                        isHidden
                                          ? 'border-[#1e2736] text-slate-600 line-through'
                                          : stItem.isDexOnly
                                            ? stItem.isPosGex
                                              ? 'border-sky-500/50 bg-sky-500/10 text-sky-200'
                                              : 'border-violet-500/50 bg-violet-500/10 text-violet-200'
                                            : stItem.tag === 'CW'
                                              ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-300'
                                              : stItem.tag === 'PW'
                                                ? 'border-rose-500/60 bg-rose-500/15 text-rose-300'
                                                : stItem.isPosGex
                                                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
                                                  : 'border-rose-500/40 bg-rose-500/10 text-rose-200'
                                      }`}
                                    >
                                      {stItem.tag} {stItem.strike >= 1000 ? Math.round(stItem.strike) : stItem.strike.toFixed(1)}
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          );
                        })()}
                      </div>

                      {/* Lines, Axis Flags & Migration Trail */}
                      <div className="space-y-1.5 pt-1 border-t border-[#1e2736]">
                        <label className="flex items-center justify-between py-0.5 cursor-pointer text-slate-200">
                          <span>GEX / DEX Level Lines</span>
                          <input type="checkbox" checked={showGexLevelLines} onChange={(e) => setShowGexLevelLines(e.target.checked)} className="accent-emerald-500" />
                        </label>
                        <label className="flex items-center justify-between py-0.5 cursor-pointer text-slate-200">
                          <span>Labels &amp; Axis Price Flags</span>
                          <input type="checkbox" checked={showWallLines} onChange={(e) => setShowWallLines(e.target.checked)} className="accent-emerald-500" />
                        </label>
                        {effectiveGex15m && (
                          <div className="space-y-1.5 pt-1 border-t border-[#1e2736]/80">
                            <label className="flex items-center justify-between py-0.5 cursor-pointer text-slate-200">
                              <span>15m Wall Migration Trail</span>
                              <input
                                type="checkbox"
                                checked={gexTrailCfg.show15mTrail}
                                onChange={(e) => setGexTrailCfg((p) => ({ ...p, show15mTrail: e.target.checked }))}
                                className="accent-emerald-500"
                              />
                            </label>
                            {gexTrailCfg.show15mTrail && (
                              <div className="grid grid-cols-5 gap-1.5 items-center p-1.5 rounded border border-[#1e2736] bg-[#0b0e14] text-[10px]">
                                <label className="flex items-center gap-1 text-slate-300">
                                  <span>CW</span>
                                  <input
                                    type="color"
                                    value={gexTrailCfg.cwColor}
                                    onChange={(e) => setGexTrailCfg((p) => ({ ...p, cwColor: e.target.value }))}
                                    className="w-5 h-4 bg-transparent border-0 cursor-pointer"
                                  />
                                </label>
                                <label className="flex items-center gap-1 text-slate-300">
                                  <span>PW</span>
                                  <input
                                    type="color"
                                    value={gexTrailCfg.pwColor}
                                    onChange={(e) => setGexTrailCfg((p) => ({ ...p, pwColor: e.target.value }))}
                                    className="w-5 h-4 bg-transparent border-0 cursor-pointer"
                                  />
                                </label>
                                <label className="flex items-center gap-1 text-slate-300">
                                  <span>Flip</span>
                                  <input
                                    type="color"
                                    value={gexTrailCfg.flipColor}
                                    onChange={(e) => setGexTrailCfg((p) => ({ ...p, flipColor: e.target.value }))}
                                    className="w-5 h-4 bg-transparent border-0 cursor-pointer"
                                  />
                                </label>
                                <select
                                  value={gexTrailCfg.lineWidth}
                                  onChange={(e) => setGexTrailCfg((p) => ({ ...p, lineWidth: Number(e.target.value) || 1.4 }))}
                                  className="px-1 py-0.5 rounded border border-[#1e2736] bg-[#111621] text-slate-200"
                                >
                                  <option value={1}>1px</option>
                                  <option value={1.4}>1.4px</option>
                                  <option value={2}>2px</option>
                                </select>
                                <select
                                  value={gexTrailCfg.lineStyle}
                                  onChange={(e) => setGexTrailCfg((p) => ({ ...p, lineStyle: e.target.value as 'solid' | 'dashed' }))}
                                  className="px-1 py-0.5 rounded border border-[#1e2736] bg-[#111621] text-slate-200"
                                >
                                  <option value="dashed">Dash</option>
                                  <option value="solid">Solid</option>
                                </select>
                              </div>
                            )}
                          </div>
                        )}
                        <div className="flex items-center justify-between py-0.5 text-slate-200">
                          <span>Touch-Lock Anti-Runaway (15m)</span>
                          <select
                            value={gexTrailCfg.touchLockRadiusMult ?? 1.0}
                            onChange={(e) => setGexTrailCfg((p) => ({ ...p, touchLockRadiusMult: Number(e.target.value) }))}
                            className="px-1.5 py-0.5 rounded border border-[#1e2736] bg-[#111621] text-slate-200 text-[10px]"
                          >
                            <option value={0}>Off</option>
                            <option value={1}>Normal (1x)</option>
                            <option value={1.6}>Strong (1.6x)</option>
                          </select>
                        </div>

                        {/* GEX Movement & Update Thresholds */}
                        <div className="p-2 rounded border border-[#1e2736] bg-[#0b0e14] space-y-2 mt-1">
                          <div className="flex flex-wrap items-center justify-between gap-1.5">
                            <span className="text-[10px] font-semibold uppercase tracking-wider text-emerald-300">
                              Movement Thresholds
                            </span>
                            <div className="flex flex-wrap items-center gap-1">
                              {[
                                {
                                  label: 'Live',
                                  cfg: { spotPct: 0, wallPct: 0, netGexPct: 0, softRefreshSec: 1, softSpotPct: 0, softWallPct: 0, softNetGexPct: 0, checkIntervalSec: 1 },
                                },
                                {
                                  label: 'Responsive',
                                  cfg: { spotPct: 0.04, wallPct: 0.03, netGexPct: 2, softRefreshSec: 15, softSpotPct: 0.02, softWallPct: 0.02, softNetGexPct: 1, checkIntervalSec: 1.5 },
                                },
                                {
                                  label: 'Balanced',
                                  cfg: { spotPct: 0.12, wallPct: 0.10, netGexPct: 6, softRefreshSec: 45, softSpotPct: 0.05, softWallPct: 0.04, softNetGexPct: 2.5, checkIntervalSec: 3 },
                                },
                                {
                                  label: 'Stable',
                                  cfg: { spotPct: 0.25, wallPct: 0.20, netGexPct: 12, softRefreshSec: 90, softSpotPct: 0.12, softWallPct: 0.10, softNetGexPct: 6, checkIntervalSec: 4 },
                                },
                                {
                                  label: 'Locked',
                                  cfg: { spotPct: 0.50, wallPct: 0.35, netGexPct: 20, softRefreshSec: 180, softSpotPct: 0.30, softWallPct: 0.25, softNetGexPct: 15, checkIntervalSec: 5 },
                                },
                              ].map((preset) => {
                                const isActive =
                                  Math.abs(gexStabCfg.spotPct - preset.cfg.spotPct) < 0.001 &&
                                  Math.abs(gexStabCfg.wallPct - preset.cfg.wallPct) < 0.001 &&
                                  Math.abs(gexStabCfg.netGexPct - preset.cfg.netGexPct) < 0.05 &&
                                  gexStabCfg.softRefreshSec === preset.cfg.softRefreshSec;
                                return (
                                  <button
                                    key={preset.label}
                                    type="button"
                                    onClick={() => {
                                      setGexStabCfg(preset.cfg);
                                      void saveGexStability(preset.cfg);
                                    }}
                                    className={`px-1.5 py-0.5 rounded border text-[9.5px] transition-colors ${
                                      isActive
                                        ? 'border-emerald-500 bg-emerald-500/20 text-emerald-200 font-semibold'
                                        : 'border-[#1e2736] bg-[#111621] text-slate-300 hover:text-white hover:border-emerald-500/60'
                                    }`}
                                  >
                                    {preset.label}
                                  </button>
                                );
                              })}
                            </div>
                          </div>

                          <div className="flex items-center justify-between text-[9.5px] font-mono text-slate-400 px-1 py-0.5 rounded bg-[#111621] border border-[#1e2736]">
                            <span>Wall updates in view</span>
                            <span className="text-emerald-300 font-semibold">
                              {gexStepStats.steps} step{gexStepStats.steps === 1 ? '' : 's'} / {gexStepStats.total} bars
                            </span>
                          </div>

                          {(() => {
                            const refSpot = liveSpot > 0 ? liveSpot : activeCandles[activeCandles.length - 1]?.c || 0;
                            const fmtPts = (pct: number) =>
                              pct === 0
                                ? 'Live (no gate)'
                                : refSpot > 0
                                  ? `~${((refSpot * pct) / 100).toFixed(refSpot < 100 ? 2 : 1)} pts`
                                  : `${pct}%`;
                            return (
                              <div className="grid grid-cols-2 gap-1.5 text-[10px]">
                                <label className="space-y-0.5">
                                  <span className="text-slate-400">Spot Move (%) · <span className="text-sky-400">{fmtPts(gexStabCfg.spotPct)}</span></span>
                                  <input
                                    type="number"
                                    min={0}
                                    max={5}
                                    step={0.01}
                                    value={gexStabCfg.spotPct}
                                    onChange={(e) => setGexStabCfg((p) => ({ ...p, spotPct: Number(e.target.value) }))}
                                    className="w-full px-1.5 py-1 rounded border border-[#1e2736] bg-[#111621] text-slate-200 font-mono"
                                  />
                                </label>
                                <label className="space-y-0.5">
                                  <span className="text-slate-400">Wall / Flip (%) · <span className="text-sky-400">{fmtPts(gexStabCfg.wallPct)}</span></span>
                                  <input
                                    type="number"
                                    min={0}
                                    max={5}
                                    step={0.01}
                                    value={gexStabCfg.wallPct}
                                    onChange={(e) => setGexStabCfg((p) => ({ ...p, wallPct: Number(e.target.value) }))}
                                    className="w-full px-1.5 py-1 rounded border border-[#1e2736] bg-[#111621] text-slate-200 font-mono"
                                  />
                                </label>
                                <label className="space-y-0.5">
                                  <span className="text-slate-400">Net GEX Shift (%)</span>
                                  <input
                                    type="number"
                                    min={0}
                                    max={100}
                                    step={0.5}
                                    value={gexStabCfg.netGexPct}
                                    onChange={(e) => setGexStabCfg((p) => ({ ...p, netGexPct: Number(e.target.value) }))}
                                    className="w-full px-1.5 py-1 rounded border border-[#1e2736] bg-[#111621] text-slate-200 font-mono"
                                  />
                                </label>
                                <label className="space-y-0.5">
                                  <span className="text-slate-400">Check Cadence (s)</span>
                                  <input
                                    type="number"
                                    min={0.5}
                                    max={30}
                                    step={0.5}
                                    value={gexStabCfg.checkIntervalSec}
                                    onChange={(e) => setGexStabCfg((p) => ({ ...p, checkIntervalSec: Number(e.target.value) }))}
                                    className="w-full px-1.5 py-1 rounded border border-[#1e2736] bg-[#111621] text-slate-200 font-mono"
                                  />
                                </label>
                                <label className="space-y-0.5">
                                  <span className="text-slate-400">Drift Catch-Up (s)</span>
                                  <input
                                    type="number"
                                    min={5}
                                    max={900}
                                    step={5}
                                    value={gexStabCfg.softRefreshSec}
                                    onChange={(e) => setGexStabCfg((p) => ({ ...p, softRefreshSec: Number(e.target.value) }))}
                                    className="w-full px-1.5 py-1 rounded border border-[#1e2736] bg-[#111621] text-slate-200 font-mono"
                                  />
                                </label>
                                <label className="space-y-0.5">
                                  <span className="text-slate-400">Drift Spot (%) · <span className="text-emerald-400">{fmtPts(gexStabCfg.softSpotPct)}</span></span>
                                  <input
                                    type="number"
                                    min={0.005}
                                    max={5}
                                    step={0.005}
                                    value={gexStabCfg.softSpotPct}
                                    onChange={(e) => setGexStabCfg((p) => ({ ...p, softSpotPct: Number(e.target.value) }))}
                                    className="w-full px-1.5 py-1 rounded border border-[#1e2736] bg-[#111621] text-slate-200 font-mono"
                                  />
                                </label>
                                <label className="space-y-0.5">
                                  <span className="text-slate-400">Drift Wall (%) · <span className="text-emerald-400">{fmtPts(gexStabCfg.softWallPct)}</span></span>
                                  <input
                                    type="number"
                                    min={0.005}
                                    max={5}
                                    step={0.005}
                                    value={gexStabCfg.softWallPct}
                                    onChange={(e) => setGexStabCfg((p) => ({ ...p, softWallPct: Number(e.target.value) }))}
                                    className="w-full px-1.5 py-1 rounded border border-[#1e2736] bg-[#111621] text-slate-200 font-mono"
                                  />
                                </label>
                                <label className="space-y-0.5">
                                  <span className="text-slate-400">Drift Net GEX (%)</span>
                                  <input
                                    type="number"
                                    min={0.1}
                                    max={50}
                                    step={0.25}
                                    value={gexStabCfg.softNetGexPct}
                                    onChange={(e) => setGexStabCfg((p) => ({ ...p, softNetGexPct: Number(e.target.value) }))}
                                    className="w-full px-1.5 py-1 rounded border border-[#1e2736] bg-[#111621] text-slate-200 font-mono"
                                  />
                                </label>
                              </div>
                            );
                          })()}

                          <div className="flex items-center justify-between gap-2 pt-0.5">
                            <span className="text-[9.5px] font-mono text-emerald-400 truncate">
                              {gexStabNote || 'Persists on server'}
                            </span>
                            <div className="flex items-center gap-1.5 shrink-0">
                              <button
                                type="button"
                                disabled={gexStabBusy}
                                onClick={() => void saveGexStability({ reset: true })}
                                className="px-2 py-0.5 rounded border border-[#1e2736] bg-[#111621] text-[10px] text-slate-300 hover:text-white disabled:opacity-50"
                              >
                                Reset
                              </button>
                              <button
                                type="button"
                                disabled={gexStabBusy}
                                onClick={() => void saveGexStability(gexStabCfg)}
                                className="px-2 py-0.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white text-[10px] font-semibold disabled:opacity-50"
                              >
                                {gexStabBusy ? 'Saving...' : 'Save'}
                              </button>
                            </div>
                          </div>
                        </div>
                      </div>

                      {/* Live Levels Readout (strictly mirrors active butterfly wing(s)) */}
                      {activeDailyCard || active15mCard ? (
                        <div className={`grid gap-2 ${activeDailyCard && active15mCard ? 'grid-cols-2' : 'grid-cols-1'}`}>
                          {activeDailyCard && (
                            <div className="p-2 rounded border border-[#1e2736] bg-[#0c1018] space-y-1 text-[10px]">
                              <div className="text-amber-300 font-semibold">DAILY OI</div>
                              {effectiveGexDaily && (
                                <>
                                  <div className="flex justify-between">
                                    <span className="text-slate-400">CW/PW</span>
                                    <span className="text-slate-100">{st.cw ? fmtAxisPrice(st.cw) : '—'} / {st.pw ? fmtAxisPrice(st.pw) : '—'}</span>
                                  </div>
                                  <div className="flex justify-between">
                                    <span className="text-slate-400">Flip</span>
                                    <span className="text-amber-300">{st.flip ? fmtAxisPrice(st.flip) : '—'}</span>
                                  </div>
                                </>
                              )}
                              {effectiveDexDaily && (
                                <div className="flex justify-between">
                                  <span className="text-slate-400">+D / -D</span>
                                  <span className="text-sky-300">
                                    {stDexPos ? fmtAxisPrice(stDexPos.nq_strike) : '—'} / {stDexNeg ? fmtAxisPrice(stDexNeg.nq_strike) : '—'}
                                  </span>
                                </div>
                              )}
                            </div>
                          )}
                          {active15mCard && (
                            <div className="p-2 rounded border border-[#1e2736] bg-[#0c1018] space-y-1 text-[10px]">
                              <div className="text-emerald-300 font-semibold">15M DELAYED</div>
                              {effectiveGex15m && (
                                <>
                                  <div className="flex justify-between">
                                    <span className="text-slate-400">CW/PW</span>
                                    <span className="text-slate-100">{dl.cw ? fmtAxisPrice(dl.cw) : '—'} / {dl.pw ? fmtAxisPrice(dl.pw) : '—'}</span>
                                  </div>
                                  <div className="flex justify-between">
                                    <span className="text-slate-400">Flip</span>
                                    <span className="text-emerald-300">{dl.flip ? fmtAxisPrice(dl.flip) : '—'}</span>
                                  </div>
                                </>
                              )}
                              {effectiveDex15m && (
                                <div className="flex justify-between">
                                  <span className="text-slate-400">+D / -D</span>
                                  <span className="text-sky-300">
                                    {dlDexPos ? fmtAxisPrice(dlDexPos.nq_strike) : '—'} / {dlDexNeg ? fmtAxisPrice(dlDexNeg.nq_strike) : '—'}
                                  </span>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      ) : (
                        <div className="p-2 rounded border border-[#1e2736] bg-[#0c1018] text-[10px] text-slate-400 text-center">
                          No active butterfly cloud selected. Pick a wing above to show live levels.
                        </div>
                      )}

                      {zoneRows.length > 0 && (
                        <div className="max-h-32 overflow-y-auto border border-[#1e2736] rounded bg-[#0b0e14] divide-y divide-[#1a2232]">
                          {zoneRows.map((z) => (
                            <div key={`${z.zType}-${z.strike}-${z.tag}`} className="px-2 py-1 flex items-center justify-between gap-2 text-[10px]">
                              <div className="min-w-0 flex items-center gap-1.5">
                                <span className={z.zType === 'GEX' ? (z.gex >= 0 ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold') : 'text-sky-400 font-semibold'}>
                                  {z.zType}
                                </span>
                                <span className="text-slate-100 font-semibold">{fmtAxisPrice(z.strike)}</span>
                              </div>
                              <span className="text-slate-200">{fmtCompactMoney(z.zType === 'DEX' ? z.dex : z.gex)}</span>
                            </div>
                          ))}
                        </div>
                      )}

                      <div className="pt-1 border-t border-[#1e2736] flex justify-end">
                        <button
                          type="button"
                          onClick={() => {
                            setGexVisible(true);
                            setShowGexDeltaCol(true);
                            setShowGexLevelLines(true);
                            setShowWallLines(true);
                            setGexLevelFilter({
                              showCw: true,
                              showPw: true,
                              showFlip: true,
                              showGexPos: true,
                              showGexNeg: true,
                              showDexPos: true,
                              showDexNeg: true,
                              ranks: [1, 2, 3, 4, 5, 6, 7],
                              hiddenStrikes: [],
                            });
                            handleButterflyPairChange(['15m_gex', '15m_dex', 'volume_delta']);
                          }}
                          className="px-2.5 py-1 rounded border border-[#1e2736] bg-[#111621] text-[10px] text-slate-300 hover:text-white hover:border-slate-500 transition-colors"
                        >
                          Reset GEX/DEX Defaults
                        </button>
                      </div>
                    </div>
                  );
                })()}

                {/* Right-Edge Resting DOM Depth Settings */}
                {indicatorsTab === 'dom' && (
                  <div className="space-y-3 font-mono text-[11px]">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-cyan-300">Right-Edge Resting DOM Orders</span>
                      <label className="flex items-center gap-1.5 cursor-pointer text-slate-200">
                        <input
                          type="checkbox"
                          checked={showDomCol && domCfg.enabled}
                          onChange={(e) => {
                            const v = e.target.checked;
                            setShowDomCol(v);
                            setDomCfg((p) => ({ ...p, enabled: v }));
                          }}
                          className="accent-cyan-500"
                        />
                        <span>Enabled</span>
                      </label>
                    </div>
                    <p className="text-[10px] text-slate-400 leading-relaxed font-sans">
                      Green resting buyers and red resting sellers render flush left of the price axis, sized proportionally to their exact resting order sizes and swept smoothly as price trades through levels. Orders at or above threshold highlight with numeric size labels at the bar tip.
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                      <label className="space-y-1">
                        <span className="block text-[10px] text-slate-400">Levels Per Side (10–200)</span>
                        <input
                          type="number"
                          min={10}
                          max={200}
                          value={domCfg.maxLevels}
                          onChange={(e) =>
                            setDomCfg((p) => ({
                              ...p,
                              maxLevels: Math.max(10, Math.min(200, Number(e.target.value) || 120)),
                            }))
                          }
                          className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-100 text-right"
                        />
                      </label>
                      <label className="space-y-1">
                        <span className="block text-[10px] text-slate-400">Min Resting Size (0 = All)</span>
                        <input
                          type="number"
                          min={0}
                          max={5000}
                          value={domCfg.minSizeFilter}
                          onChange={(e) =>
                            setDomCfg((p) => ({ ...p, minSizeFilter: Math.max(0, Number(e.target.value) || 0) }))
                          }
                          className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-100 text-right"
                        />
                      </label>
                      <label className="space-y-1">
                        <span className="block text-[10px] text-slate-400">Size Label Threshold</span>
                        <input
                          type="number"
                          min={1}
                          max={5000}
                          value={domCfg.labelMinSize}
                          onChange={(e) =>
                            setDomCfg((p) => ({ ...p, labelMinSize: Math.max(1, Number(e.target.value) || 25) }))
                          }
                          className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-100 text-right"
                        />
                      </label>
                      <label className="space-y-1">
                        <span className="block text-[10px] text-slate-400">Max Bar Width (px)</span>
                        <input
                          type="number"
                          min={48}
                          max={240}
                          value={domCfg.maxWidthPx}
                          onChange={(e) =>
                            setDomCfg((p) => ({ ...p, maxWidthPx: Math.max(48, Math.min(240, Number(e.target.value) || 148)) }))
                          }
                          className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-100 text-right"
                        />
                      </label>
                    </div>
                    <div className="flex flex-wrap items-center gap-1 pt-1">
                      {[30, 60, 120, 200].map((lv) => (
                        <button
                          key={lv}
                          type="button"
                          onClick={() => setDomCfg((p) => ({ ...p, maxLevels: lv }))}
                          className={`px-2 py-0.5 rounded border text-[10px] ${
                            domCfg.maxLevels === lv
                              ? 'border-cyan-500 bg-cyan-500/20 text-cyan-200 font-semibold'
                              : 'border-[#1e2736] text-slate-400 hover:text-slate-200'
                          }`}
                        >
                          {lv}L
                        </button>
                      ))}
                      {[0, 5, 25, 50].map((ms) => (
                        <button
                          key={`ms-${ms}`}
                          type="button"
                          onClick={() => setDomCfg((p) => ({ ...p, minSizeFilter: ms }))}
                          className={`px-2 py-0.5 rounded border text-[10px] ${
                            domCfg.minSizeFilter === ms
                              ? 'border-emerald-500 bg-emerald-500/20 text-emerald-200 font-semibold'
                              : 'border-[#1e2736] text-slate-400 hover:text-slate-200'
                          }`}
                        >
                          {ms === 0 ? 'All Sz' : `≥${ms}`}
                        </button>
                      ))}
                    </div>
                    <div className="space-y-1.5 pt-1 border-t border-[#1e2736]">
                      <label className="flex items-center justify-between cursor-pointer text-slate-200">
                        <span>Pull / Stack Delta (+ / - Labels)</span>
                        <input
                          type="checkbox"
                          checked={domCfg.showPullStack}
                          onChange={(e) => setDomCfg((p) => ({ ...p, showPullStack: e.target.checked }))}
                          className="accent-cyan-500"
                        />
                      </label>
                    </div>
                  </div>
                )}

                {/* CVD Sub-Pane Settings */}
                {indicatorsTab === 'cvd' && (
                  <div className="space-y-3 font-mono text-[11px]">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-teal-300">CVD &amp; Delta Histogram Sub-Pane</span>
                      <label className="flex items-center gap-1.5 cursor-pointer text-slate-200">
                        <input
                          type="checkbox"
                          checked={showCvdPane}
                          onChange={(e) => setShowCvdPane(e.target.checked)}
                          className="accent-teal-500"
                        />
                        <span>Enabled</span>
                      </label>
                    </div>
                    <label className="flex items-center justify-between p-2 rounded border border-[#1e2736] bg-[#0c1018] cursor-pointer text-slate-200">
                      <span>Visible on Chart</span>
                      <input
                        type="checkbox"
                        checked={cvdVisible}
                        onChange={(e) => setCvdVisible(e.target.checked)}
                        className="accent-teal-500"
                      />
                    </label>
                  </div>
                )}

                {/* RSI Settings */}
                {indicatorsTab === 'rsi' && (
                  <div className="space-y-3 font-mono text-[11px]">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-violet-300">RSI Oscillator HUD</span>
                      <label className="flex items-center gap-1.5 cursor-pointer text-slate-200">
                        <input
                          type="checkbox"
                          checked={rsiCfg.enabled}
                          onChange={(e) => setRsiCfg((p) => ({ ...p, enabled: e.target.checked }))}
                          className="accent-violet-500"
                        />
                        <span>Enabled</span>
                      </label>
                    </div>
                    <div className="grid grid-cols-3 gap-2">
                      <label className="space-y-1">
                        <span className="block text-[10px] text-slate-400">Length</span>
                        <input
                          type="number"
                          min={2}
                          max={100}
                          value={rsiCfg.period}
                          onChange={(e) =>
                            setRsiCfg((p) => ({ ...p, period: Math.max(2, Math.min(100, Number(e.target.value) || 14)) }))
                          }
                          className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-100 text-right"
                        />
                      </label>
                      <label className="space-y-1">
                        <span className="block text-[10px] text-slate-400">Overbought</span>
                        <input
                          type="number"
                          min={55}
                          max={95}
                          value={rsiCfg.ob}
                          onChange={(e) => setRsiCfg((p) => ({ ...p, ob: Number(e.target.value) || 70 }))}
                          className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-100 text-right"
                        />
                      </label>
                      <label className="space-y-1">
                        <span className="block text-[10px] text-slate-400">Oversold</span>
                        <input
                          type="number"
                          min={5}
                          max={45}
                          value={rsiCfg.os}
                          onChange={(e) => setRsiCfg((p) => ({ ...p, os: Number(e.target.value) || 30 }))}
                          className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-100 text-right"
                        />
                      </label>
                    </div>
                  </div>
                )}

                {/* Bubbles Indicator Settings */}
                {indicatorsTab === 'bubbles' && (
                  <div className="space-y-3 font-mono text-[11px]">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-emerald-300">Absorption &amp; Exhaustion Bubbles</span>
                      <label className="flex items-center gap-1.5 cursor-pointer text-slate-200">
                        <input
                          type="checkbox"
                          checked={bubblesCfg.enabled}
                          onChange={(e) => setBubblesCfg((p) => ({ ...p, enabled: e.target.checked }))}
                          className="accent-emerald-500"
                        />
                        <span>Enabled</span>
                      </label>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <label className="flex items-center justify-between p-2 rounded border border-[#1e2736] bg-[#0c1018] cursor-pointer text-slate-200">
                        <span>Absorption</span>
                        <input
                          type="checkbox"
                          checked={bubblesCfg.showAbsorption}
                          onChange={(e) => setBubblesCfg((p) => ({ ...p, showAbsorption: e.target.checked }))}
                          className="accent-emerald-500"
                        />
                      </label>
                      <label className="flex items-center justify-between p-2 rounded border border-[#1e2736] bg-[#0c1018] cursor-pointer text-slate-200">
                        <span>Exhaustion</span>
                        <input
                          type="checkbox"
                          checked={bubblesCfg.showExhaustion}
                          onChange={(e) => setBubblesCfg((p) => ({ ...p, showExhaustion: e.target.checked }))}
                          className="accent-amber-500"
                        />
                      </label>
                    </div>
                    <div className="flex items-center justify-between gap-2 p-2 rounded border border-[#1e2736] bg-[#0c1018]">
                      <label className="flex items-center gap-1.5 text-slate-300">
                        <span>Bull Color</span>
                        <input
                          type="color"
                          value={bubblesCfg.bullColor}
                          onChange={(e) => setBubblesCfg((p) => ({ ...p, bullColor: e.target.value }))}
                          className="w-6 h-5 bg-transparent border-0 cursor-pointer"
                        />
                      </label>
                      <label className="flex items-center gap-1.5 text-slate-300">
                        <span>Bear Color</span>
                        <input
                          type="color"
                          value={bubblesCfg.bearColor}
                          onChange={(e) => setBubblesCfg((p) => ({ ...p, bearColor: e.target.value }))}
                          className="w-6 h-5 bg-transparent border-0 cursor-pointer"
                        />
                      </label>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <label className="space-y-1">
                        <span className="block text-[10px] text-slate-400">Min Lots Threshold</span>
                        <input
                          type="number"
                          min={1}
                          max={1000}
                          value={bubblesCfg.minLots}
                          onChange={(e) =>
                            setBubblesCfg((p) => ({ ...p, minLots: Math.max(1, Math.min(1000, Number(e.target.value) || 15)) }))
                          }
                          className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-100 text-right"
                        />
                      </label>
                      <label className="space-y-1">
                        <span className="block text-[10px] text-slate-400">Exhaustion Ratio</span>
                        <input
                          type="number"
                          min={1.1}
                          max={5}
                          step={0.1}
                          value={bubblesCfg.volRatio}
                          onChange={(e) =>
                            setBubblesCfg((p) => ({ ...p, volRatio: Math.max(1.1, Math.min(5, Number(e.target.value) || 1.5)) }))
                          }
                          className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-100 text-right"
                        />
                      </label>
                    </div>
                    <label className="block space-y-1">
                      <div className="flex justify-between text-[10px] text-slate-400">
                        <span>Bubble Size Scale</span>
                        <span className="text-slate-200">{bubblesCfg.sizeScale.toFixed(1)}x</span>
                      </div>
                      <input
                        type="range"
                        min={0.5}
                        max={2.2}
                        step={0.1}
                        value={bubblesCfg.sizeScale}
                        onChange={(e) => setBubblesCfg((p) => ({ ...p, sizeScale: Number(e.target.value) }))}
                        className="w-full accent-emerald-500"
                      />
                    </label>
                    <label className="block space-y-1">
                      <div className="flex justify-between text-[10px] text-slate-400">
                        <span>Opacity</span>
                        <span className="text-slate-200">{Math.round(bubblesCfg.opacity * 100)}%</span>
                      </div>
                      <input
                        type="range"
                        min={0.2}
                        max={1}
                        step={0.05}
                        value={bubblesCfg.opacity}
                        onChange={(e) => setBubblesCfg((p) => ({ ...p, opacity: Number(e.target.value) }))}
                        className="w-full accent-emerald-500"
                      />
                    </label>
                  </div>
                )}

                {/* Style, Colorway & Historical UTC Archive Sync */}
                {indicatorsTab === 'style' && (
                  <div className="space-y-3">
                    <div>
                      <div className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider mb-1.5">
                        Candle &amp; Footprint Colorway
                      </div>
                      <div className="grid grid-cols-2 gap-1.5 font-mono text-[11px]">
                        {CANDLE_COLORWAYS.map((preset) => {
                          const active = candleColorway === preset.id;
                          return (
                            <button
                              key={preset.id}
                              type="button"
                              onClick={() => setCandleColorway(preset.id)}
                              className={`flex items-center gap-2 px-2 py-1.5 rounded border text-left transition-colors ${
                                active
                                  ? 'border-sky-500 bg-sky-500/15 text-white font-semibold'
                                  : 'border-[#1e2736] bg-[#0c1018] text-slate-300 hover:border-slate-500'
                              }`}
                            >
                              <span className="flex items-center gap-0.5 shrink-0">
                                <span className="w-2.5 h-3.5 rounded-[2px] border border-slate-500/50" style={{ backgroundColor: preset.bullFill }} />
                                <span className="w-2.5 h-3.5 rounded-[2px] border border-slate-500/50" style={{ backgroundColor: preset.bearFill }} />
                              </span>
                              <span className="truncate">{preset.label}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => setChartTheme((t) => (t === 'dark' ? 'classic' : 'dark'))}
                      className="w-full inline-flex items-center justify-center gap-1.5 px-2 py-1.5 rounded border border-[#1e2736] bg-[#151b26] text-slate-200 hover:border-slate-500 font-mono text-[11px]"
                    >
                      {chartTheme === 'dark' ? <Moon className="w-3.5 h-3.5 text-sky-400" /> : <Sun className="w-3.5 h-3.5 text-amber-400" />}
                      <span>{chartTheme === 'dark' ? 'Dark Mode' : 'Light Mode'}</span>
                    </button>

                    <label className="flex items-center justify-between p-2 rounded border border-[#1e2736] bg-[#0c1018] cursor-pointer text-slate-200 font-mono text-[11px]">
                      <span>Footprint Clusters in Candles</span>
                      <input
                        type="checkbox"
                        checked={effectiveShowFootprint}
                        onChange={(e) => handleToggleFootprint(e.target.checked)}
                        className="accent-sky-500"
                      />
                    </label>

                    <label className="flex items-center justify-between p-2 rounded border border-[#1e2736] bg-[#0c1018] cursor-pointer text-slate-200 font-mono text-[11px]">
                      <div className="pr-2">
                        <div className="text-slate-100">Exact Ticks Only (No Estimates)</div>
                        <div className="text-[9.5px] text-slate-400">Hide estimated Bias cells &amp; Δ on OHLC-only bars</div>
                      </div>
                      <input
                        type="checkbox"
                        checked={exactTicksOnly}
                        onChange={(e) => setExactTicksOnly(e.target.checked)}
                        className="accent-emerald-500 shrink-0"
                      />
                    </label>

                    <div className="space-y-2 p-2 rounded border border-[#1e2736] bg-[#0c1018] font-mono text-[11px]">
                      <label className="block space-y-1">
                        <span className="block text-[10px] text-slate-400">Footprint Cell Display Mode</span>
                        <select
                          value={styleCfg.footprintMode}
                          onChange={(e) =>
                            setStyleCfg((p) => ({ ...p, footprintMode: e.target.value as FootprintDisplayMode }))
                          }
                          className="w-full px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-200"
                        >
                          <option value="bid_ask">Bid × Ask</option>
                          <option value="volume">Total Volume Profile</option>
                          <option value="delta">Net Delta (Ask − Bid)</option>
                          <option value="bid_ask_hist">Bid × Ask Histogram</option>
                        </select>
                      </label>
                      <label className="block space-y-1">
                        <div className="flex justify-between text-[10px] text-slate-400">
                          <span>Candle Body Opacity</span>
                          <span className="text-slate-200">{Math.round(styleCfg.candleOpacity * 100)}%</span>
                        </div>
                        <input
                          type="range"
                          min={0.15}
                          max={1}
                          step={0.05}
                          value={styleCfg.candleOpacity}
                          onChange={(e) => setStyleCfg((p) => ({ ...p, candleOpacity: Number(e.target.value) }))}
                          className="w-full accent-sky-500"
                        />
                      </label>
                      <label className="block space-y-1">
                        <div className="flex justify-between text-[10px] text-slate-400">
                          <span>Wick Opacity</span>
                          <span className="text-slate-200">{Math.round(styleCfg.wickOpacity * 100)}%</span>
                        </div>
                        <input
                          type="range"
                          min={0.15}
                          max={1}
                          step={0.05}
                          value={styleCfg.wickOpacity}
                          onChange={(e) => setStyleCfg((p) => ({ ...p, wickOpacity: Number(e.target.value) }))}
                          className="w-full accent-sky-500"
                        />
                      </label>
                      <label className="block space-y-1">
                        <div className="flex justify-between text-[10px] text-slate-400">
                          <span>Cell Text Opacity</span>
                          <span className="text-slate-200">{Math.round(styleCfg.cellTextOpacity * 100)}%</span>
                        </div>
                        <input
                          type="range"
                          min={0.25}
                          max={1}
                          step={0.05}
                          value={styleCfg.cellTextOpacity}
                          onChange={(e) => setStyleCfg((p) => ({ ...p, cellTextOpacity: Number(e.target.value) }))}
                          className="w-full accent-sky-500"
                        />
                      </label>
                      <label className="flex items-center justify-between cursor-pointer text-slate-200">
                        <span>Bar Close Countdown Timer</span>
                        <input
                          type="checkbox"
                          checked={styleCfg.showCountdown}
                          onChange={(e) => setStyleCfg((p) => ({ ...p, showCountdown: e.target.checked }))}
                          className="accent-sky-500"
                        />
                      </label>
                      <label className="flex items-center justify-between cursor-pointer text-slate-200">
                        <span>Multi-Session Shading (ET)</span>
                        <input
                          type="checkbox"
                          checked={styleCfg.sessionShading}
                          onChange={(e) => setStyleCfg((p) => ({ ...p, sessionShading: e.target.checked }))}
                          className="accent-sky-500"
                        />
                      </label>
                    </div>

                    <div className="pt-2 border-t border-[#1e2736] space-y-1.5">
                      <div className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider">
                        Historical {getTimezoneSuffix(activeTz)} Jump &amp; Archive
                      </div>
                      <div className="flex items-center gap-1.5 font-mono">
                        <input
                          type="datetime-local"
                          value={dateInput}
                          onChange={(e) => setDateInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              handleJumpToDatetime();
                              setSettingsOpen(false);
                            }
                          }}
                          aria-label="Jump chart to date and time"
                          className="flex-1 min-w-0 px-2 py-1 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-200 text-[11px]"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            handleJumpToDatetime();
                            setSettingsOpen(false);
                          }}
                          className="px-2.5 py-1 rounded bg-sky-600 hover:bg-sky-500 text-white text-[11px] font-semibold whitespace-nowrap shrink-0"
                        >
                          Go
                        </button>
                      </div>
                      {onSyncArchive && (
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[10px] text-slate-400 font-mono truncate">
                            {dataCoverage?.candles?.horizon_note || 'Multi-year archive'}
                          </span>
                          <button
                            type="button"
                            disabled={isSyncingArchive}
                            onClick={() => {
                              void onSyncArchive();
                            }}
                            className="px-2 py-0.5 rounded border border-sky-500/40 bg-sky-500/10 hover:bg-sky-500/20 text-sky-300 text-[10px] font-medium disabled:opacity-50 whitespace-nowrap shrink-0"
                          >
                            {isSyncingArchive ? 'Syncing…' : 'Sync 1Y'}
                          </button>
                        </div>
                      )}
                      {archiveSyncNote && <div className="text-[10px] font-mono text-emerald-400">{archiveSyncNote}</div>}
                      <div className="text-[10px] text-slate-500 font-mono tabular-nums">
                        {candles.length.toLocaleString()} loaded · {localCachedCount.toLocaleString()} cached · {liveTicksCount.toLocaleString()} ticks
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* All Drawings & Tools Dropdown (Replaces Left Rail) */}
          <div className="relative" ref={drawingsDropdownRef}>
            <button
              type="button"
              onClick={() => setDrawingsDropdownOpen((v) => !v)}
              title="Drawing Tools, Fixed Range VP, Magnet Snap & Colors"
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded border transition-colors whitespace-nowrap shrink-0 ${
                drawingsDropdownOpen || activeTool !== 'pan'
                  ? 'border-sky-500 bg-sky-600 text-white font-semibold'
                  : 'border-[#1e2736] bg-[#151b26] text-slate-200 hover:border-slate-500'
              }`}
            >
              <PenTool className="w-3.5 h-3.5 text-sky-400" />
              <span>
                {activeTool === 'pan'
                  ? 'Drawings'
                  : activeTool === 'vp_range'
                    ? 'Fixed VP'
                    : activeTool === 'long_pos'
                      ? 'Long Pos'
                      : activeTool === 'short_pos'
                        ? 'Short Pos'
                        : activeTool === 'date_price_range'
                          ? 'Date & Price'
                          : activeTool}
              </span>
              <ChevronDown className={`w-3 h-3 opacity-70 transition-transform ${drawingsDropdownOpen ? 'rotate-180' : ''}`} />
            </button>
            {drawingsDropdownOpen && (
              <div
                style={popoverCoords.drawings}
                className="fixed z-[80] overflow-y-auto rounded-lg border border-[#283449] bg-[#111621] shadow-2xl p-2 space-y-1.5 text-xs font-mono"
              >
                {(
                  [
                    { id: 'pan' as const, icon: MousePointer2, label: 'Cursor / Pan' },
                    { id: 'vp_range' as const, icon: BarChart2, label: 'Fixed Range VP' },
                    { id: 'long_pos' as const, icon: TrendingUp, label: 'Long Position' },
                    { id: 'short_pos' as const, icon: TrendingDown, label: 'Short Position' },
                    { id: 'trendline' as const, icon: TrendingUp, label: 'Trendline' },
                    { id: 'hline' as const, icon: Minus, label: 'Horizontal Line' },
                    { id: 'rect' as const, icon: Square, label: 'Rectangle Zone' },
                    { id: 'fib' as const, icon: FibIcon, label: 'Fib Retracement' },
                    { id: 'avwap' as const, icon: Anchor, label: 'Anchored VWAP' },
                    { id: 'measure' as const, icon: Ruler, label: 'Measure Tool' },
                    { id: 'date_price_range' as const, icon: CalendarRange, label: 'Date & Price Range' },
                  ]
                ).map((t) => {
                  const ToolIcon = t.icon;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => {
                        setDraftDrawing(null);
                        setDraftVpRange(null);
                        if (t.id === 'vp_range') setShowLeftVp(true);
                        setActiveTool(t.id);
                        setDrawingsDropdownOpen(false);
                      }}
                      className={`w-full text-left px-2 py-1.5 rounded flex items-center gap-2 transition-colors ${
                        activeTool === t.id ? 'bg-sky-600 text-white font-semibold' : 'text-slate-300 hover:bg-[#1a2232]'
                      }`}
                    >
                      <ToolIcon className="w-3.5 h-3.5 shrink-0" />
                      <span>{t.label}</span>
                    </button>
                  );
                })}

                <div className="border-t border-[#1e2736] pt-1.5 space-y-1.5">
                  <button
                    type="button"
                    onClick={() => setMagnetEnabled((v) => !v)}
                    className={`w-full text-left px-2 py-1.5 rounded flex items-center justify-between ${
                      magnetEnabled ? 'text-cyan-300 font-semibold bg-cyan-500/10' : 'text-slate-300 hover:bg-[#1a2232]'
                    }`}
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <Magnet className="w-3.5 h-3.5" />
                      <span>Magnet Snap</span>
                    </span>
                    <span>{magnetEnabled ? 'ON' : 'OFF'}</span>
                  </button>

                  <div className="flex items-center justify-between px-2 py-1">
                    <span className="text-[10px] text-slate-400">Color</span>
                    <div className="flex items-center gap-1.5">
                      {DRAWING_COLORS.map((col) => (
                        <button
                          key={col}
                          type="button"
                          onClick={() => setDrawColor(col)}
                          className={`w-3.5 h-3.5 rounded-sm transition-transform ${
                            drawColor === col ? 'ring-1 ring-white scale-110' : 'opacity-70 hover:opacity-100'
                          }`}
                          style={{ backgroundColor: col }}
                          aria-label={`Select drawing color ${col}`}
                        />
                      ))}
                    </div>
                  </div>
                </div>

                <div className="border-t border-[#1e2736] pt-1.5 grid grid-cols-2 gap-1">
                  <button
                    type="button"
                    disabled={!drawings.length}
                    onClick={() => setDrawings((prev) => prev.slice(0, -1))}
                    className="inline-flex items-center justify-center gap-1 px-2 py-1.5 rounded bg-[#151b26] text-slate-300 hover:bg-[#1a2232] disabled:opacity-30"
                  >
                    <Undo2 className="w-3 h-3" />
                    <span>Undo</span>
                  </button>
                  <button
                    type="button"
                    disabled={!drawings.length && !fixedVpRange}
                    onClick={() => {
                      if (selectedObject?.kind === 'vp_range') {
                        setFixedVpRange(null);
                        setDraftVpRange(null);
                        setSelectedObject(null);
                      } else if (selectedDrawingId) {
                        setDrawings((prev) => prev.filter((d) => d.id !== selectedDrawingId));
                        setSelectedObject(null);
                      } else {
                        setDrawings([]);
                        setDraftDrawing(null);
                        setFixedVpRange(null);
                        setDraftVpRange(null);
                        setSelectedObject(null);
                      }
                      setDrawingsDropdownOpen(false);
                    }}
                    className="inline-flex items-center justify-center gap-1 px-2 py-1.5 rounded bg-rose-500/10 text-rose-400 hover:bg-rose-500/20 disabled:opacity-30"
                  >
                    <Trash2 className="w-3 h-3" />
                    <span>{selectedObject ? 'Delete' : 'Clear'}</span>
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Non-Saving Manual Replay Mode */}
          <button
            type="button"
            onClick={() => {
              if (!replayActive) {
                setReplayBarIdx(Math.max(1, candles.length - 35));
                setReplayActive(true);
                setReplayPlaying(false);
                setReplayPickMode(true);
              } else {
                setReplayActive(false);
                setReplayPlaying(false);
                setReplayPickMode(false);
              }
            }}
            title="Manual Replay Mode (Replays price action without saving a backtest session)"
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded border transition-colors whitespace-nowrap shrink-0 ${
              replayActive
                ? 'border-emerald-500 bg-emerald-500/20 text-emerald-300 font-semibold'
                : 'border-[#1e2736] bg-[#151b26] text-slate-300 hover:border-slate-500'
            }`}
          >
            <Scissors className="w-3.5 h-3.5 text-emerald-400" />
            <span>Replay</span>
          </button>

          {/* 1-Click Colorway & Canvas Mode Switcher */}
          <div className="relative" ref={paletteRef}>
            {(() => {
              const activeCw = getColorwaySpec(candleColorway);
              return (
                <>
                  <button
                    type="button"
                    onClick={() => setPaletteOpen((v) => !v)}
                    title="Quick Switch Candle Colorway & Canvas Theme"
                    className={`inline-flex items-center gap-1.5 px-2 py-1 rounded border transition-colors whitespace-nowrap shrink-0 ${
                      paletteOpen
                        ? 'border-sky-500 bg-sky-500/15 text-white font-semibold'
                        : 'border-[#1e2736] bg-[#151b26] text-slate-200 hover:border-slate-500'
                    }`}
                  >
                    <span className="inline-flex items-center gap-0.5 shrink-0">
                      <span className="w-2 h-3 rounded-[1px] border border-slate-500/50" style={{ backgroundColor: activeCw.bullFill }} />
                      <span className="w-2 h-3 rounded-[1px] border border-slate-500/50" style={{ backgroundColor: activeCw.bearFill }} />
                    </span>
                    <Palette className="w-3 h-3 text-slate-400 hidden sm:inline" />
                  </button>

                  {paletteOpen && (
                    <div
                      style={popoverCoords.palette}
                      className="fixed z-[80] overflow-y-auto rounded-lg border border-[#283449] bg-[#111621] shadow-2xl p-2.5 space-y-2.5 text-xs font-mono"
                    >
                      <div className="flex items-center justify-between">
                        <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                          Colorway Palette
                        </span>
                        <button
                          type="button"
                          onClick={() => setChartTheme((t) => (t === 'dark' ? 'classic' : 'dark'))}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[#1e2736] bg-[#151b26] text-slate-200 hover:border-slate-500 text-[10px]"
                        >
                          {chartTheme === 'dark' ? <Moon className="w-3 h-3 text-sky-400" /> : <Sun className="w-3 h-3 text-amber-400" />}
                          <span>{chartTheme === 'dark' ? 'Dark' : 'Light'}</span>
                        </button>
                      </div>
                      <div className="grid grid-cols-2 gap-1.5">
                        {CANDLE_COLORWAYS.map((preset) => {
                          const active = candleColorway === preset.id;
                          return (
                            <button
                              key={preset.id}
                              type="button"
                              onClick={() => {
                                setCandleColorway(preset.id);
                                setPaletteOpen(false);
                              }}
                              className={`flex items-center gap-2 px-2 py-1.5 rounded border text-left transition-colors ${
                                active
                                  ? 'border-sky-500 bg-sky-500/20 text-white font-semibold'
                                  : 'border-[#1e2736] bg-[#0c1018] text-slate-300 hover:border-slate-500'
                              }`}
                            >
                              <span className="flex items-center gap-0.5 shrink-0">
                                <span className="w-2.5 h-3.5 rounded-[2px] border border-slate-500/50" style={{ backgroundColor: preset.bullFill }} />
                                <span className="w-2.5 h-3.5 rounded-[2px] border border-slate-500/50" style={{ backgroundColor: preset.bearFill }} />
                              </span>
                              <span className="truncate text-[11px]">{preset.label}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </>
              );
            })()}
          </div>

          {/* Accessible Zoom Out / Zoom In Controls (up to 900 bars) */}
          <div className="inline-flex items-center rounded border border-[#1e2736] bg-[#151b26] overflow-hidden">
            <button
              type="button"
              onClick={() => onCandleLimitChangeRef.current(Math.min(900, Math.max(candleLimit + 10, Math.round(candleLimit * 1.35))))}
              title="Zoom Out (More Bars)"
              aria-label="Zoom out chart"
              className="px-1.5 py-1 text-slate-300 hover:text-white hover:bg-[#1e2736] transition-colors"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => onCandleLimitChangeRef.current(Math.max(8, Math.min(candleLimit - 4, Math.round(candleLimit * 0.72))))}
              title="Zoom In (Footprint Detail)"
              aria-label="Zoom in chart"
              className="px-1.5 py-1 border-l border-[#1e2736] text-slate-300 hover:text-white hover:bg-[#1e2736] transition-colors"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* ET / UTC / LOC Timezone Toggle */}
          <div className="inline-flex items-center rounded border border-[#1e2736] bg-[#151b26] overflow-hidden" title="Switch Chart Timezone (Primary: New York ET)">
            {(['ET', 'UTC', 'LOC'] as const).map((tz, i) => (
              <button
                key={tz}
                type="button"
                onClick={() => handleTimezoneSelect(tz)}
                className={`px-1.5 py-1 text-[10px] font-semibold transition-colors ${i > 0 ? 'border-l border-[#1e2736]' : ''} ${
                  activeTz === tz ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-slate-100'
                }`}
              >
                {tz}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={handleResetView}
            className={`inline-flex items-center gap-1 px-2.5 py-1 rounded text-[11px] font-semibold transition-colors whitespace-nowrap shrink-0 ${
              endTs === null && panBars === 0 && autoFitY
                ? 'bg-sky-600 text-white'
                : 'border border-sky-500/60 bg-sky-500/15 text-sky-300 hover:bg-sky-600 hover:text-white'
            }`}
          >
            <RotateCcw className="w-3 h-3" />
            <span>Live</span>
          </button>

          <button
            type="button"
            onClick={() => void toggleFullscreen()}
            title={isFullscreen ? 'Exit Full Screen' : 'Full Screen Chart'}
            aria-label={isFullscreen ? 'Exit Full Screen' : 'Full Screen Chart'}
            className="inline-flex items-center gap-1 px-2 py-1 rounded border border-[#1e2736] bg-[#151b26] text-slate-300 hover:text-white hover:border-slate-500 transition-colors whitespace-nowrap shrink-0"
          >
            {isFullscreen ? <Minimize2 className="w-3.5 h-3.5 text-sky-400" /> : <Maximize2 className="w-3.5 h-3.5" />}
            <span>{isFullscreen ? 'Exit' : 'Full'}</span>
          </button>
        </div>
      </div>

      {replayActive && (
        <div className="px-4 py-1.5 bg-[#0b0f17] border-b border-[#1e2736] flex flex-wrap items-center justify-between gap-2.5 font-mono text-xs text-slate-200">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="text-emerald-400 font-semibold uppercase tracking-wider">Replay</span>
            <span className="text-slate-400 tabular-nums">
              Bar {replayBarIdx + 1} / {candles.length}
              {activeCandles[activeCandles.length - 1]
                ? ` · ${formatZoneStamp(activeCandles[activeCandles.length - 1].t, activeTz)}`
                : ''}
            </span>
            {replayGexSnap && (
              <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 text-[10px]">
                {replayGexSnap.mode === 'vault_exact'
                  ? 'GEX Vault'
                  : replayGexSnap.mode === 'deribit_flow'
                    ? 'Deribit Flow GEX'
                    : 'BSM Replay GEX'}{' '}
                · DOM Synced
              </span>
            )}
            {replayPickMode && (
              <span className="text-[11px] text-amber-300">Click any bar on chart to jump</span>
            )}
          </div>

          {/* #6 Non-Saving Replay Trading / Quick Execution Strip */}
          {!isExternalBacktestChart && (() => {
            const curReplayPx = activeCandles[activeCandles.length - 1]?.c || 0;
            const openPnl = replaySimPos && curReplayPx > 0
              ? (replaySimPos.side === 'LONG' ? curReplayPx - replaySimPos.entryPrice : replaySimPos.entryPrice - curReplayPx) *
                replaySimPos.qty *
                replayPointMult
              : 0;
            const closedPnl = replaySimTrades.reduce((s, t) => s + t.pnlDollars, 0);
            return (
              <div className="flex flex-wrap items-center gap-1.5 px-2 py-0.5 rounded border border-[#1e2736] bg-[#111622] text-[11px]">
                <label className="inline-flex items-center gap-1 text-slate-400">
                  <span>Qty</span>
                  <input
                    type="number"
                    min={1}
                    max={50}
                    value={replayOrderQty}
                    onChange={(e) => setReplayOrderQty(Math.max(1, Math.min(50, Math.round(Number(e.target.value) || 1))))}
                    className="w-10 px-1 py-0.5 rounded border border-[#1e2736] bg-[#090c12] text-slate-100 text-right"
                  />
                </label>
                <label className="inline-flex items-center gap-1 text-slate-400">
                  <span>SL</span>
                  <input
                    type="number"
                    min={0}
                    step={0.5}
                    value={replaySlPts}
                    onChange={(e) => setReplaySlPts(Math.max(0, Number(e.target.value) || 0))}
                    className="w-12 px-1 py-0.5 rounded border border-[#1e2736] bg-[#090c12] text-slate-100 text-right"
                  />
                </label>
                <label className="inline-flex items-center gap-1 text-slate-400">
                  <span>TP</span>
                  <input
                    type="number"
                    min={0}
                    step={0.5}
                    value={replayTpPts}
                    onChange={(e) => setReplayTpPts(Math.max(0, Number(e.target.value) || 0))}
                    className="w-12 px-1 py-0.5 rounded border border-[#1e2736] bg-[#090c12] text-slate-100 text-right"
                  />
                </label>
                <button
                  type="button"
                  onClick={() => executeReplayOrder('LONG')}
                  className="px-2 py-0.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-semibold"
                >
                  Buy
                </button>
                <button
                  type="button"
                  onClick={() => executeReplayOrder('SHORT')}
                  className="px-2 py-0.5 rounded bg-rose-600 hover:bg-rose-500 text-white font-semibold"
                >
                  Sell
                </button>
                {replaySimPos && (
                  <button
                    type="button"
                    onClick={flattenReplayPos}
                    className="px-2 py-0.5 rounded border border-amber-500/50 bg-amber-500/15 text-amber-300 hover:bg-amber-500/25 font-semibold"
                  >
                    Flat ({replaySimPos.side} {replaySimPos.qty})
                  </button>
                )}
                {(replaySimPos || replaySimTrades.length > 0) && (
                  <span className="pl-1 border-l border-[#1e2736] tabular-nums">
                    {replaySimPos && (
                      <span className={openPnl >= 0 ? 'text-emerald-400 mr-2' : 'text-rose-400 mr-2'}>
                        Open {openPnl >= 0 ? '+' : ''}${Math.round(openPnl)}
                      </span>
                    )}
                    <span className={closedPnl >= 0 ? 'text-sky-300' : 'text-rose-300'}>
                      Realized {closedPnl >= 0 ? '+' : ''}${Math.round(closedPnl)} ({replaySimTrades.length})
                    </span>
                  </span>
                )}
              </div>
            );
          })()}

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setReplayPlaying(false);
                setReplayPickMode((v) => !v);
              }}
              className={`px-2 py-1 rounded border text-[11px] ${
                replayPickMode
                  ? 'border-amber-500/70 bg-amber-500/15 text-amber-300 font-semibold'
                  : 'border-[#1e2736] bg-[#151b26] text-slate-300 hover:text-white'
              }`}
            >
              Jump to Bar
            </button>
            <button
              type="button"
              disabled={replayBarIdx <= 1}
              onClick={() => {
                setReplayPlaying(false);
                setReplayBarIdx((idx) => Math.max(1, idx - 1));
              }}
              className="px-2 py-1 rounded border border-[#1e2736] bg-[#151b26] hover:bg-[#1e2736] disabled:opacity-40"
              title="Step Back 1 Bar"
            >
              <SkipBack className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => {
                setReplayPickMode(false);
                setReplayPlaying((v) => !v);
              }}
              className="px-2.5 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-semibold flex items-center gap-1"
            >
              {replayPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
              <span>{replayPlaying ? 'Pause' : 'Play'}</span>
            </button>
            <button
              type="button"
              disabled={replayBarIdx >= candles.length - 1}
              onClick={() => {
                setReplayPlaying(false);
                setReplayBarIdx((idx) => Math.min(candles.length - 1, idx + 1));
              }}
              className="px-2 py-1 rounded border border-[#1e2736] bg-[#151b26] hover:bg-[#1e2736] disabled:opacity-40"
              title="Step Forward 1 Bar"
            >
              <SkipForward className="w-3.5 h-3.5" />
            </button>
            <select
              value={replaySpeed}
              onChange={(e) => setReplaySpeed(Number(e.target.value))}
              className="px-2 py-1 rounded border border-[#1e2736] bg-[#151b26] text-slate-200 font-mono text-xs"
            >
              <option value={1}>1x</option>
              <option value={2}>2x</option>
              <option value={5}>5x</option>
              <option value={10}>10x</option>
            </select>
            <button
              type="button"
              onClick={() => {
                setReplayActive(false);
                setReplayPlaying(false);
                setReplayPickMode(false);
                setReplaySimPos(null);
                setReplaySimTrades([]);
              }}
              className="px-2 py-1 rounded bg-rose-600/80 hover:bg-rose-600 text-white"
            >
              Exit
            </button>
          </div>
        </div>
      )}

      {/* Clean Slim Timestamp & Contextual Hover Readout Bar */}
      <div className="h-7 min-h-[28px] max-h-[28px] px-3 border-b border-[#1e2736]/80 bg-[#080b11] flex flex-nowrap items-center justify-between gap-3 text-[11px] font-mono tabular-nums overflow-hidden whitespace-nowrap">
        {activeCandle ? (
          <div className="flex flex-nowrap items-center gap-2.5 text-slate-300 min-w-0 flex-1 overflow-hidden">
            <span className="text-sky-400 font-semibold">
              {formatChartCandleTime(activeCandle.t, timeframe, activeTz, true)} {getTimezoneSuffix(activeTz)}
            </span>
            {minCellVol > 0 && <span className="text-amber-300">Min {fmtCellQty(minCellVol)}</span>}
          </div>
        ) : (
          <span className="text-slate-500 text-[10.5px]">Drag to pan · Scroll to zoom</span>
        )}

        <div className="flex flex-nowrap items-center gap-3 shrink-0">
          {isLoadingOlder && <span className="text-sky-400">Loading history…</span>}
          {hoverInfo && hoverInfo.colMetrics && hoverInfo.colZone !== 'plot' && (
            <div className="flex items-center gap-2.5 text-slate-300 border-r border-[#1e2736] pr-3">
              {hoverInfo.colMetrics.gexVal !== null && (
                <span>
                  GEX{' '}
                  <span className={hoverInfo.colMetrics.gexVal >= 0 ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                    {fmtCompactMoney(hoverInfo.colMetrics.gexVal)}
                  </span>
                  {hoverInfo.colMetrics.gexConf !== null && (
                    <span className="text-slate-400 ml-1">({Math.round(hoverInfo.colMetrics.gexConf)}%)</span>
                  )}
                </span>
              )}
              {hoverInfo.colMetrics.deltaVal !== null && (
                <span>
                  DEX{' '}
                  <span className={hoverInfo.colMetrics.deltaVal >= 0 ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                    {fmtCompactMoney(hoverInfo.colMetrics.deltaVal)}
                  </span>
                  {hoverInfo.colMetrics.dexConf !== null && (
                    <span className="text-slate-400 ml-1">({Math.round(hoverInfo.colMetrics.dexConf)}%)</span>
                  )}
                </span>
              )}
              {(hoverInfo.colMetrics.domBid >= 1 || hoverInfo.colMetrics.domAsk >= 1) && (
                <span>
                  DOM{' '}
                  {hoverInfo.colMetrics.domBid >= 1 && (
                    <span className="text-emerald-400 font-semibold">B {Math.round(hoverInfo.colMetrics.domBid)}</span>
                  )}
                  {hoverInfo.colMetrics.domBid >= 1 && hoverInfo.colMetrics.domAsk >= 1 && ' / '}
                  {hoverInfo.colMetrics.domAsk >= 1 && (
                    <span className="text-rose-400 font-semibold">A {Math.round(hoverInfo.colMetrics.domAsk)}</span>
                  )}
                </span>
              )}
              <span className="text-sky-300">VP {fmtSummaryUnsigned(hoverInfo.colMetrics.vpVol)}</span>
              {hoverInfo.colMetrics.ofDeltaVal !== null && (
                <span className={hoverInfo.colMetrics.ofDeltaVal >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                  OF Δ {fmtSummarySigned(hoverInfo.colMetrics.ofDeltaVal)}
                </span>
              )}
              {showTpoCol && <span className="text-violet-300">TPO {hoverInfo.colMetrics.tpoCount}p</span>}
            </div>
          )}
          {activeLevel && activeCandle && (
            <div className="flex items-center gap-2 text-slate-200">
              <span className="text-slate-500">{activeLevel.price.toFixed(2)}:</span>
              {(() => {
                const div = getUnitDivisor(activeCandle);
                return (
                  <>
                    <span className="text-rose-400">Bid {fmtCellQty(activeLevel.bidVol / div)}</span>
                    <span className="text-slate-600">×</span>
                    <span className="text-emerald-400">Ask {fmtCellQty(activeLevel.askVol / div)}</span>
                  </>
                );
              })()}
            </div>
          )}
          {activeTool === 'vp_range' && (
            <span className="text-sky-300">
              {draftVpRange ? 'Click second bar to lock Fixed VP + Delta' : 'Click first bar to start Fixed Range VP'}
            </span>
          )}
          {draftDrawing && <span className="text-amber-300">Click second point to place {draftDrawing.type}</span>}
        </div>
      </div>

      {/* Main Superchart Canvas (Full-Width, Drawings Consolidated Into Top Dropdown) */}
      <div className={isFullscreen ? 'flex items-stretch flex-1 min-h-0' : 'flex items-stretch'}>
        <div
          ref={containerRef}
          style={!isFullscreen ? { height: `${canvasTotalH}px` } : undefined}
          className="flex-1 min-w-0 relative select-none overflow-hidden"
        >
          {/* TradingView-Style Top-Left Active Indicators Status List */}
          <div className="pointer-events-none absolute top-7 left-[64px] z-10 flex flex-col items-start gap-1 max-w-[420px] font-mono text-[10.5px]">
            {(() => {
              const hoveredIdx = hoverInfo?.candle ? findCandleIdxExact(activeCandles, hoverInfo.candle.t) : -1;
              const relHoveredIdx = hoveredIdx >= 0 ? hoveredIdx - fullIndicators.offset : -1;
              const vwapPt =
                relHoveredIdx >= 0 && relHoveredIdx < computedVwap.points.length
                  ? computedVwap.points[relHoveredIdx]
                  : computedVwap.points[computedVwap.points.length - 1];
              const vwapVal = vwapPt?.vwap ?? computedVwap.latestVwap;
              const vwapStd = vwapPt?.stdev ?? computedVwap.latestStdev;
              const vwapText =
                vwapVal !== null
                  ? `${fmtAxisPrice(vwapVal)}${vwapCfg.band1Enabled && vwapStd > 0 ? ` ±${(vwapStd * vwapCfg.band1Mult).toFixed(1)}` : ''}`
                  : '—';
              const rsiVal =
                relHoveredIdx >= 0 && fullIndicators.rsi[relHoveredIdx] !== undefined
                  ? fullIndicators.rsi[relHoveredIdx]
                  : fullIndicators.rsi[fullIndicators.rsi.length - 1];
              return [
                vwapCfg.enabled
                  ? {
                      id: 'vwap' as const,
                      label: `VWAP(${vwapCfg.anchor},${vwapCfg.source})`,
                      value: vwapText,
                      visible: vwapCfg.visible,
                      colorClass: 'text-sky-300',
                      onEye: () => setVwapCfg((p) => ({ ...p, visible: !p.visible })),
                      onRemove: () => setVwapCfg((p) => ({ ...p, enabled: false })),
                    }
                  : null,
                hvnCfg.enabled
                  ? {
                      id: 'hvn' as const,
                      label: `HVN(${hvnCfg.minImbalancePct}%)`,
                      value: computedHvnZones.length > 0 ? `${computedHvnZones.length} zones` : '0 zones',
                      visible: hvnCfg.visible,
                      colorClass: 'text-emerald-300',
                      onEye: () => setHvnCfg((p) => ({ ...p, visible: !p.visible })),
                      onRemove: () => setHvnCfg((p) => ({ ...p, enabled: false })),
                    }
                  : null,
                simpleTpoCfg.enabled
                  ? {
                      id: 'tpo' as const,
                      label: `TPO(${simpleTpoCfg.blockMinutes}m)`,
                      value:
                        computedSimpleTpo.length > 0
                          ? `POC ${fmtAxisPrice(computedSimpleTpo[computedSimpleTpo.length - 1].pocPrice)}`
                          : '—',
                      visible: simpleTpoCfg.visible,
                      colorClass: 'text-violet-300',
                      onEye: () => setSimpleTpoCfg((p) => ({ ...p, visible: !p.visible })),
                      onRemove: () => setSimpleTpoCfg((p) => ({ ...p, enabled: false })),
                    }
                  : null,
                deltaFlipCfg.enabled
                  ? {
                      id: 'delta_flip' as const,
                      label: `Δ Flip(≥${deltaFlipCfg.minDeltaMag})`,
                      value: `${computedDeltaFlips.length} sig`,
                      visible: deltaFlipCfg.visible,
                      colorClass: 'text-emerald-300',
                      onEye: () => setDeltaFlipCfg((p) => ({ ...p, visible: !p.visible })),
                      onRemove: () => setDeltaFlipCfg((p) => ({ ...p, enabled: false })),
                    }
                  : null,
                poorHlCfg.enabled
                  ? {
                      id: 'poor_hl' as const,
                      label: 'Poor H/L',
                      value: `${computedPoorHl.length} lvl`,
                      visible: poorHlCfg.visible,
                      colorClass: 'text-amber-300',
                      onEye: () => setPoorHlCfg((p) => ({ ...p, visible: !p.visible })),
                      onRemove: () => setPoorHlCfg((p) => ({ ...p, enabled: false })),
                    }
                  : null,
                orbCfg.enabled
                  ? {
                      id: 'orb' as const,
                      label: `ORB(${orbCfg.durationMins}m)`,
                      value: `${computedOrbBoxes.length} box`,
                      visible: orbCfg.visible,
                      colorClass: 'text-sky-300',
                      onEye: () => setOrbCfg((p) => ({ ...p, visible: !p.visible })),
                      onRemove: () => setOrbCfg((p) => ({ ...p, enabled: false })),
                    }
                  : null,
                sessionLevelsCfg.enabled
                  ? {
                      id: 'levels' as const,
                      label: 'Key Levels',
                      value: computedSessionLevels.summaryText,
                      visible: sessionLevelsCfg.visible,
                      colorClass: 'text-yellow-300',
                      onEye: () => setSessionLevelsCfg((p) => ({ ...p, visible: !p.visible })),
                      onRemove: () => setSessionLevelsCfg((p) => ({ ...p, enabled: false })),
                    }
                  : null,
                gexVisible
                  ? (() => {
                      let legendVal: number | null = liveGexContext.netGex;
                      if (hasButterflySync && activeButterflyPair) {
                        const firstActive =
                          activeButterflyPair.find((s) => s !== 'none' && s !== 'volume_delta') ?? null;
                        if (!firstActive) {
                          legendVal = null;
                        } else if (firstActive === 'daily_gex') {
                          legendVal = liveGexContext.allStaticWalls.cw !== null || liveGexContext.allStaticRows.length > 0
                            ? (premarketStatic?.net_gex ?? liveGexContext.allStaticRows.reduce((s, r) => s + r.gex, 0))
                            : null;
                        } else if (firstActive === 'daily_dex') {
                          legendVal = liveGexContext.allStaticRows.length > 0
                            ? (premarketStatic?.net_dex ?? liveGexContext.allStaticRows.reduce((s, r) => s + r.dex, 0))
                            : null;
                        } else if (firstActive === '15m_dex') {
                          legendVal = liveGexContext.allDelayedRows.length > 0
                            ? liveGexContext.allDelayedRows.reduce((s, r) => s + r.dex, 0)
                            : null;
                        } else {
                          legendVal = liveGexContext.allDelayedRows.length > 0
                            ? liveGexContext.allDelayedRows.reduce((s, r) => s + r.gex, 0)
                            : null;
                        }
                      }
                      return {
                        id: 'gex' as const,
                        label: activeGexLegendMeta.shortLabel,
                        value: legendVal !== null && Number.isFinite(legendVal) ? fmtCompactMoney(legendVal) : '—',
                        visible: gexVisible,
                        colorClass: legendVal !== null && legendVal < 0 ? 'text-rose-300' : 'text-emerald-300',
                        onEye: () => setGexVisible((v) => !v),
                        onRemove: () => setGexVisible(false),
                      };
                    })()
                  : null,
                showDomCol && domCfg.enabled
                  ? {
                      id: 'dom' as const,
                      label: `DOM Resting(≥${domCfg.labelMinSize})`,
                      value: `${domBadgeCounts.bids}B / ${domBadgeCounts.asks}A`,
                      visible: domCfg.visible,
                      colorClass: 'text-cyan-300',
                      onEye: () => setDomCfg((p) => ({ ...p, visible: !p.visible })),
                      onRemove: () => {
                        setShowDomCol(false);
                        setDomCfg((p) => ({ ...p, enabled: false }));
                      },
                    }
                  : null,
                showCvdPane
                  ? {
                      id: 'cvd' as const,
                      label: 'CVD Sub-Pane',
                      value: activeCandle ? fmtSummarySigned(activeCandle.delta / getUnitDivisor(activeCandle)) : '—',
                      visible: cvdVisible,
                      colorClass: 'text-teal-300',
                      onEye: () => setCvdVisible((v) => !v),
                      onRemove: () => setShowCvdPane(false),
                    }
                  : null,
                rsiCfg.enabled
                  ? {
                      id: 'rsi' as const,
                      label: `RSI(${rsiCfg.period})`,
                      value: rsiVal !== undefined ? rsiVal.toFixed(1) : '—',
                      visible: rsiCfg.visible,
                      colorClass: 'text-violet-300',
                      onEye: () => setRsiCfg((p) => ({ ...p, visible: !p.visible })),
                      onRemove: () => setRsiCfg((p) => ({ ...p, enabled: false })),
                    }
                  : null,
                bubblesCfg.enabled
                  ? {
                      id: 'bubbles' as const,
                      label: `Bubbles(≥${bubblesCfg.minLots})`,
                      value: `${bubblesCfg.sizeScale.toFixed(1)}x`,
                      visible: bubblesCfg.visible,
                      colorClass: 'text-emerald-300',
                      onEye: () => setBubblesCfg((p) => ({ ...p, visible: !p.visible })),
                      onRemove: () => setBubblesCfg((p) => ({ ...p, enabled: false })),
                    }
                  : null,
              ] as const;
            })()
              .filter((x): x is NonNullable<typeof x> => x !== null)
              .map((ind) => (
                <div
                  key={ind.id}
                  className="pointer-events-auto group inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-[#0c1018]/78 hover:bg-[#131a27]/95 border border-[#1e2736]/70 backdrop-blur-xs transition-colors"
                >
                  <span className={`font-semibold ${ind.visible ? ind.colorClass : 'text-slate-500 line-through'}`}>
                    {ind.label}
                  </span>
                  <span className="text-slate-300 tabular-nums">{ind.visible ? ind.value : 'Hidden'}</span>
                  <div className="inline-flex items-center gap-0.5 ml-0.5 opacity-75 group-hover:opacity-100">
                    <button
                      type="button"
                      onClick={ind.onEye}
                      title={ind.visible ? 'Hide Indicator' : 'Show Indicator'}
                      className="p-0.5 text-slate-400 hover:text-white"
                    >
                      {ind.visible ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setIndicatorsTab(ind.id);
                        setSettingsOpen(true);
                      }}
                      title="Indicator Settings"
                      className="p-0.5 text-slate-400 hover:text-sky-300"
                    >
                      <Settings className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      onClick={ind.onRemove}
                      title="Remove Indicator"
                      className="p-0.5 text-slate-400 hover:text-rose-400"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              ))}
          </div>
          {/* Floating Single-Click Chart Object Inspector (Part 1 #2) */}
          {selectedObject && (() => {
            const selDrw = selectedDrawingId ? drawings.find((d) => d.id === selectedDrawingId) : null;
            if (selectedObject.kind === 'drawing' && !selDrw) return null;
            if (selectedObject.kind === 'vp_range' && !fixedVpRange) return null;
            const kindLabel = selDrw
              ? ({
                  hline: 'H-Line',
                  trendline: 'Trendline',
                  rect: 'Zone Box',
                  fib: 'Fib',
                  avwap: 'AVWAP',
                  measure: 'Measure',
                  date_price_range: 'Date & Price',
                  long_pos: 'Long Pos',
                  short_pos: 'Short Pos',
                } as const)[selDrw.type]
              : 'Fixed VP';
            const tickNudge = Math.max(chartStats.baseStep || 0.25, 0.25);

            return (
              <div className="absolute top-3 left-1/2 -translate-x-1/2 z-20 inline-flex flex-wrap items-center gap-2 px-2.5 py-1.5 rounded-lg border border-[#2c3b54] bg-[#0e131d]/95 backdrop-blur shadow-xl text-[11px] font-mono">
                <span className="text-sky-300 font-semibold uppercase tracking-wide">{kindLabel}</span>
                {selectedObject.kind === 'vp_range' && fixedVpRange && (
                  <div className="flex items-center gap-1 border-l border-[#1e2736] pl-2">
                    <input
                      type="text"
                      value={snapshotNameDraft}
                      onChange={(e) => setSnapshotNameDraft(e.target.value)}
                      placeholder="Snapshot label..."
                      className="w-24 px-1.5 py-0.5 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-100 text-[10px]"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const name = snapshotNameDraft.trim() || `VP ${vpSnapshots.length + 1}`;
                        setVpSnapshots((prev) => [
                          ...prev,
                          {
                            id: `vps-${Date.now()}`,
                            name,
                            t1: Math.min(fixedVpRange.t1, fixedVpRange.t2),
                            t2: Math.max(fixedVpRange.t1, fixedVpRange.t2),
                            visible: true,
                            color: anchoredVpCfg.vaColor,
                          },
                        ]);
                        setSnapshotNameDraft('');
                      }}
                      className="px-1.5 py-0.5 rounded bg-amber-600/80 hover:bg-amber-600 text-white text-[10px]"
                    >
                      Save VP
                    </button>
                  </div>
                )}
                {selDrw && (selDrw.type === 'long_pos' || selDrw.type === 'short_pos') && (() => {
                  const isLong = selDrw.type === 'long_pos';
                  const entry = selDrw.p1;
                  const tp = selDrw.p2 ?? entry;
                  const sl = selDrw.p3 ?? entry;
                  const step = Math.max(chartStats.baseStep >= 10 ? 0.5 : chartStats.baseStep || 0.25, 0.01);
                  const rrDen = Math.abs(entry - sl);
                  const rrNum = Math.abs(tp - entry);
                  const rrText = rrDen > 1e-6 ? `${(rrNum / rrDen).toFixed(2)}:1` : '—';
                  return (
                    <div className="flex items-center gap-1.5 border-l border-[#1e2736] pl-2">
                      <label className="flex items-center gap-1 text-slate-300">
                        <span className="text-[10px] text-slate-400">E</span>
                        <input
                          type="number"
                          step={step}
                          value={entry}
                          onChange={(e) => {
                            const v = Number(e.target.value);
                            if (!Number.isFinite(v) || v <= 0) return;
                            setDrawings((prev) =>
                              prev.map((d) => {
                                if (d.id !== selDrw.id) return d;
                                const nextE = isLong
                                  ? Math.max((d.p3 ?? v) + step, Math.min((d.p2 ?? v) - step, v))
                                  : Math.max((d.p2 ?? v) + step, Math.min((d.p3 ?? v) - step, v));
                                return { ...d, p1: nextE };
                              }),
                            );
                          }}
                          className="w-20 px-1 py-0.5 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-100 text-[10px]"
                        />
                      </label>
                      <label className="flex items-center gap-1 text-emerald-300">
                        <span className="text-[10px]">TP</span>
                        <input
                          type="number"
                          step={step}
                          value={tp}
                          onChange={(e) => {
                            const v = Number(e.target.value);
                            if (!Number.isFinite(v) || v <= 0) return;
                            setDrawings((prev) =>
                              prev.map((d) =>
                                d.id === selDrw.id
                                  ? { ...d, p2: isLong ? Math.max(d.p1 + step, v) : Math.min(d.p1 - step, v) }
                                  : d,
                              ),
                            );
                          }}
                          className="w-20 px-1 py-0.5 rounded border border-emerald-500/40 bg-[#0b0e14] text-emerald-300 text-[10px]"
                        />
                      </label>
                      <label className="flex items-center gap-1 text-rose-300">
                        <span className="text-[10px]">SL</span>
                        <input
                          type="number"
                          step={step}
                          value={sl}
                          onChange={(e) => {
                            const v = Number(e.target.value);
                            if (!Number.isFinite(v) || v <= 0) return;
                            setDrawings((prev) =>
                              prev.map((d) =>
                                d.id === selDrw.id
                                  ? { ...d, p3: isLong ? Math.min(d.p1 - step, v) : Math.max(d.p1 + step, v) }
                                  : d,
                              ),
                            );
                          }}
                          className="w-20 px-1 py-0.5 rounded border border-rose-500/40 bg-[#0b0e14] text-rose-300 text-[10px]"
                        />
                      </label>
                      <span className="text-[10px] text-amber-300 font-semibold">R:R {rrText}</span>
                    </div>
                  );
                })()}
                {selDrw && (
                  <>
                    <div className="flex items-center gap-1 border-l border-[#1e2736] pl-2">
                      {DRAWING_COLORS.map((col) => (
                        <button
                          key={col}
                          type="button"
                          title={`Set color ${col}`}
                          onClick={() => setDrawings((prev) => prev.map((d) => (d.id === selDrw.id ? { ...d, color: col } : d)))}
                          className={`w-3.5 h-3.5 rounded-sm transition-transform ${
                            selDrw.color === col ? 'ring-1 ring-white scale-110' : 'opacity-75 hover:opacity-100'
                          }`}
                          style={{ backgroundColor: col }}
                        />
                      ))}
                      <select
                        value={selDrw.lineWidth ?? 1.5}
                        onChange={(e) =>
                          setDrawings((prev) =>
                            prev.map((d) => (d.id === selDrw.id ? { ...d, lineWidth: Number(e.target.value) || 1.5 } : d)),
                          )
                        }
                        className="ml-1 px-1 py-0.5 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-200 text-[10px]"
                        title="Stroke Width"
                      >
                        <option value={1}>1px</option>
                        <option value={1.5}>1.5px</option>
                        <option value={2}>2px</option>
                        <option value={3}>3px</option>
                      </select>
                      <button
                        type="button"
                        onClick={() =>
                          setDrawings((prev) => prev.map((d) => (d.id === selDrw.id ? { ...d, dashed: !d.dashed } : d)))
                        }
                        className={`px-1.5 py-0.5 rounded border text-[10px] ${
                          selDrw.dashed
                            ? 'border-sky-500/60 bg-sky-500/20 text-sky-200'
                            : 'border-[#1e2736] bg-[#151b26] text-slate-300'
                        }`}
                      >
                        Dash
                      </button>
                      {selDrw.type === 'fib' && (
                        <label className="inline-flex items-center gap-1 pl-1 text-[10px] text-amber-300 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={Boolean(selDrw.showExtensions)}
                            onChange={(e) =>
                              setDrawings((prev) =>
                                prev.map((d) => (d.id === selDrw.id ? { ...d, showExtensions: e.target.checked } : d)),
                              )
                            }
                            className="accent-amber-500"
                          />
                          <span>Ext</span>
                        </label>
                      )}
                    </div>
                    <div className="flex items-center gap-1 border-l border-[#1e2736] pl-2">
                      {drawingTemplates.slice(0, 4).map((tpl) => (
                        <button
                          key={tpl.id}
                          type="button"
                          onClick={() =>
                            setDrawings((prev) =>
                              prev.map((d) =>
                                d.id === selDrw.id
                                  ? { ...d, color: tpl.color, lineWidth: tpl.lineWidth, dashed: tpl.dashed }
                                  : d,
                              ),
                            )
                          }
                          title={`Apply preset ${tpl.name}`}
                          className="px-1.5 py-0.5 rounded border border-[#1e2736] bg-[#151b26] hover:border-slate-500 text-slate-200 text-[10px]"
                        >
                          {tpl.name}
                        </button>
                      ))}
                      <input
                        type="text"
                        value={tplNameDraft}
                        onChange={(e) => setTplNameDraft(e.target.value)}
                        placeholder="Preset..."
                        className="w-16 px-1 py-0.5 rounded border border-[#1e2736] bg-[#0b0e14] text-slate-100 text-[10px]"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          const name = tplNameDraft.trim() || `Style ${drawingTemplates.length + 1}`;
                          setDrawingTemplates((prev) => [
                            ...prev,
                            {
                              id: `tpl-${Date.now()}`,
                              name,
                              color: selDrw.color,
                              lineWidth: selDrw.lineWidth ?? 1.5,
                              dashed: Boolean(selDrw.dashed),
                            },
                          ]);
                          setTplNameDraft('');
                        }}
                        className="px-1.5 py-0.5 rounded bg-sky-600/80 hover:bg-sky-600 text-white text-[10px]"
                      >
                        Save
                      </button>
                    </div>
                    <button
                      type="button"
                      title="Clone Drawing"
                      onClick={() => {
                        const cloneId = `drw_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
                        const cloned: ChartDrawing = {
                          ...selDrw,
                          id: cloneId,
                          t1: selDrw.t1 + barStepMs,
                          p1: selDrw.p1 + tickNudge * 4,
                          ...(selDrw.t2 !== undefined ? { t2: selDrw.t2 + barStepMs } : {}),
                          ...(selDrw.p2 !== undefined ? { p2: selDrw.p2 + tickNudge * 4 } : {}),
                          ...(selDrw.p3 !== undefined ? { p3: selDrw.p3 + tickNudge * 4 } : {}),
                        };
                        setDrawings((prev) => [...prev, cloned]);
                        setSelectedObject({ kind: 'drawing', id: cloneId });
                      }}
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-[#1e2736] bg-[#151b26] text-slate-200 hover:border-sky-500/60 hover:text-sky-300"
                    >
                      <Copy className="w-3 h-3" />
                      <span>Clone</span>
                    </button>
                  </>
                )}
                <button
                  type="button"
                  title="Delete Selected Object"
                  onClick={() => {
                    if (selDrw) {
                      setDrawings((prev) => prev.filter((d) => d.id !== selDrw.id));
                    } else {
                      setFixedVpRange(null);
                      setDraftVpRange(null);
                    }
                    setSelectedObject(null);
                  }}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-rose-500/40 bg-rose-500/15 text-rose-300 hover:bg-rose-500/25"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>Delete</span>
                </button>
                <button
                  type="button"
                  title="Deselect"
                  onClick={() => setSelectedObject(null)}
                  className="p-0.5 text-slate-400 hover:text-slate-100"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            );
          })()}

          <canvas
            ref={canvasRef}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            onDoubleClick={handleDoubleClick}
            onContextMenu={handleContextMenu}
            onPointerLeave={() => {
              if (hoverCommitTimerRef.current !== null) {
                window.clearTimeout(hoverCommitTimerRef.current);
                hoverCommitTimerRef.current = null;
              }
              if (dragStateRef.current.mode === 'none') {
                pointerPosRef.current = null;
                paintCrosshairOverlayRef.current();
                setHoverInfo(null);
                setWingHover(null);
                setHoveredPriceLineId(null);
                setHoveredVpEdge(null);
                setHoveredDrwCursor(null);
                if (lastSyncHoverTsRef.current !== null) {
                  lastSyncHoverTsRef.current = null;
                  onHoverCandleTsChangeRef.current?.(null);
                }
                onHoverPriceChangeRef.current?.(null);
              }
            }}
            className={`block w-full touch-none overscroll-contain ${
              hoveredVpEdge ||
              dragStateRef.current.mode === 'drag_vp_left' ||
              dragStateRef.current.mode === 'drag_vp_right' ||
              hoveredDrwCursor === 'ew-resize' ||
              dragStateRef.current.mode === 'drag_drw_width'
                ? 'cursor-ew-resize'
                : hoveredPriceLineId ||
                    dragStateRef.current.mode === 'drag_price_line' ||
                    hoveredDrwCursor === 'ns-resize' ||
                    dragStateRef.current.mode === 'drag_drw_tp' ||
                    dragStateRef.current.mode === 'drag_drw_sl' ||
                    dragStateRef.current.mode === 'drag_drw_entry'
                  ? 'cursor-ns-resize'
                  : hoveredDrwCursor === 'move' || dragStateRef.current.mode === 'drag_drw_move'
                    ? 'cursor-move'
                    : dragStateRef.current.mode === 'drag_drw_p1' ||
                        dragStateRef.current.mode === 'drag_drw_p2' ||
                        jumpToBarActive ||
                        activeTool !== 'pan'
                      ? 'cursor-crosshair'
                      : isDragging
                        ? 'cursor-grabbing'
                        : 'cursor-grab'
            }`}
          />
          <canvas
            ref={crosshairCanvasRef}
            className="pointer-events-none absolute inset-0 block w-full h-full z-[5]"
          />
          {showGexDeltaCol && gexVisible && !activeButterflyPair && (
            <div
              className="absolute z-20 top-1/2 -translate-y-1/2 w-[276px]"
              style={{ right: `${(effectiveDomActive ? domCfg.maxWidthPx : 0) + (showTpoCol ? 64 : 0) + 84}px` }}
            >
              <ButterflyCloudInlineSetup compact onConfirm={handleButterflyPairChange} />
            </div>
          )}
          {/* Per-wing 2-step timeframe selector covering ONLY wing(s) set to Volume / Delta Profile */}
          {showGexDeltaCol && gexVisible && activeButterflyPair && (() => {
            const ovLayout = getLayout(containerWidth);
            const ovPlotH = Math.max(
              180,
              canvasTotalH - ovLayout.padTop - ovLayout.footerH - ovLayout.cvdPaneH - ovLayout.rsiPaneH - ovLayout.overlaySubPaneH,
            );
            return ([0, 1, 2] as const).map((slotIdx) => {
              if (activeButterflyPair[slotIdx] !== 'volume_delta') return null;
              const ww = ovLayout.wingWidths[slotIdx];
              const zx = ovLayout.wingZeros[slotIdx];
              if (ww <= 0) return null;
              const picker = vpPickerState[slotIdx] || { step: 'unit', unit: null };
              const savedTf = vpButterflyTfs[slotIdx];
              const leftPx = Math.max(0, Math.round(zx - ww * 0.5));
              if (picker.step === 'done' && savedTf) {
                const isLiveToday = savedTf.unit === 'current_day';
                const wingInfo = chartButterflyGrid?.wings[slotIdx];
                const wingLabel =
                  wingInfo && wingInfo.kind === 'vp'
                    ? !wingInfo.ready && (wingInfo as { needsOlderForDay?: boolean }).needsOlderForDay
                      ? `Loading ${wingInfo.tfLabel}…`
                      : wingInfo.tfLabel
                    : formatVpButterflyTf(savedTf);
                return (
                  <button
                    key={`vp-badge-${slotIdx}`}
                    type="button"
                    onClick={() =>
                      setVpPickerState((cur) => ({ ...cur, [slotIdx]: { step: 'unit', unit: null } }))
                    }
                    title={
                      isLiveToday
                        ? `Current Day (${wingLabel} ${activeTz}, live updating) — click to change`
                        : savedTf.unit === 'previous_day'
                          ? `Previous Day (${wingLabel} ${activeTz}) — click to change`
                          : 'Change Volume / Delta Profile timeframe'
                    }
                    className="absolute z-20 inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-yellow-400/50 bg-[#0b0f17]/88 hover:bg-[#141b29] text-yellow-200 text-[9.5px] font-mono font-semibold shadow-md transition-colors -translate-x-1/2 whitespace-nowrap"
                    style={{
                      left: `${Math.round(zx)}px`,
                      top: `${ovLayout.padTop + 6}px`,
                    }}
                  >
                    {isLiveToday && (
                      <span className="inline-block w-1.5 h-1.5 rounded-full bg-emerald-400" />
                    )}
                    <span>VP/Δ · {wingLabel}</span>
                    <ChevronDown className="w-2.5 h-2.5 opacity-80" />
                  </button>
                );
              }
              return (
                <div
                  key={`vp-picker-${slotIdx}`}
                  className="absolute z-20 flex flex-col items-center justify-center px-1.5 py-2 rounded border border-white/15 bg-[#0b0f17]/82 backdrop-blur-[3px] shadow-xl"
                  style={{
                    left: `${leftPx}px`,
                    top: `${ovLayout.padTop + 2}px`,
                    width: `${Math.round(ww)}px`,
                    height: `${Math.max(120, ovPlotH - 4)}px`,
                  }}
                >
                  {picker.step === 'unit' || !picker.unit ? (
                    <div className="w-full max-w-[136px] flex flex-col gap-1.5">
                      <div className="flex items-center justify-between gap-1 text-[9.5px] font-mono text-slate-300 pb-0.5">
                        <span className="truncate">Timeframe</span>
                        {savedTf && (
                          <button
                            type="button"
                            onClick={() =>
                              setVpPickerState((cur) => ({
                                ...cur,
                                [slotIdx]: { step: 'done', unit: savedTf.unit },
                              }))
                            }
                            aria-label="Close timeframe picker"
                            className="p-0.5 rounded text-slate-400 hover:text-white"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                      {VP_UNIT_OPTIONS.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => {
                            if (opt.id === 'current_day' || opt.id === 'previous_day') {
                              handleVpButterflyTfSelect(slotIdx, { unit: opt.id, value: 1 });
                            } else {
                              setVpPickerState((cur) => ({
                                ...cur,
                                [slotIdx]: { step: 'amount', unit: opt.id },
                              }));
                            }
                          }}
                          className={`w-full py-1.5 px-2 rounded border bg-[#131a27]/95 text-[10.5px] font-mono font-semibold transition-colors ${
                            opt.id === 'current_day'
                              ? 'border-emerald-500/60 hover:border-emerald-400 text-emerald-200 hover:text-emerald-100'
                              : opt.id === 'previous_day'
                                ? 'border-sky-500/50 hover:border-sky-400 text-sky-200 hover:text-sky-100'
                                : 'border-slate-600/70 hover:border-yellow-400/80 hover:text-yellow-200 text-slate-100'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="w-full max-w-[136px] flex flex-col gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          setVpPickerState((cur) => ({
                            ...cur,
                            [slotIdx]: { step: 'unit', unit: null },
                          }))
                        }
                        className="self-start text-[9.5px] font-mono text-slate-400 hover:text-slate-100 mb-0.5"
                      >
                        ← {picker.unit.charAt(0).toUpperCase() + picker.unit.slice(1)}
                      </button>
                      {VP_DURATION_OPTIONS[picker.unit].map((dur) => (
                        <button
                          key={dur.value}
                          type="button"
                          onClick={() =>
                            handleVpButterflyTfSelect(slotIdx, { unit: picker.unit!, value: dur.value })
                          }
                          className="w-full py-1.5 px-2 rounded border border-slate-600/70 bg-[#131a27]/95 hover:border-yellow-400/80 hover:text-yellow-200 text-slate-100 text-[10.5px] font-mono font-semibold transition-colors"
                        >
                          {dur.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              );
            });
          })()}
        </div>
      </div>
      {wingHover && (
        <div
          className="fixed z-[130] pointer-events-none rounded-lg border border-slate-600/80 bg-[#0b0f17]/95 backdrop-blur-sm px-3 py-2 text-[10.5px] font-mono tabular-nums shadow-2xl min-w-[205px]"
          style={{
            left: Math.min(typeof window !== 'undefined' ? window.innerWidth - 230 : wingHover.x + 14, wingHover.x + 14),
            top: Math.max(12, Math.min(typeof window !== 'undefined' ? window.innerHeight - 145 : wingHover.y - 24, wingHover.y - 24)),
          }}
        >
          <div className="flex items-center justify-between gap-2 pb-1 mb-1 border-b border-slate-700/70">
            <span className="font-semibold text-slate-100">{wingHover.label}</span>
            <span className="text-slate-300">
              {fmtAxisPrice(wingHover.nqStrike)}
              {wingHover.metric !== 'vp_delta' && (
                <span className="text-slate-500 ml-1">({wingHover.strike})</span>
              )}
            </span>
          </div>
          {(() => {
            const hovCw = getColorwaySpec(candleColorway);
            const hovIsGoldWhite = candleColorway === 'white_gold';
            const hovPutCol = candleColorway === 'white_black' ? '#f8fafc' : hovCw.bullFill;
            const hovCallCol = candleColorway === 'white_black' ? '#e2e8f0' : hovCw.bearFill;
            const hovNetCol = hovIsGoldWhite ? '#38bdf8' : '#fbbf24';
            if (wingHover.metric === 'vp_delta') {
              const fmtContracts = (v: number) => {
                const abs = Math.abs(v);
                if (abs >= 10) return Math.round(abs).toLocaleString();
                if (abs === 0) return '0';
                return abs.toFixed(abs >= 1 ? 1 : 2);
              };
              const dVal = wingHover.vpDelta ?? 0;
              const pVal = wingHover.vpPosDelta ?? 0;
              const nVal = wingHover.vpNegDelta ?? 0;
              if (wingHover.vpSide === 'volume') {
                return (
                  <div className="space-y-0.5">
                    {wingHover.vpIsPoc && (
                      <div className="text-[9.5px] font-semibold" style={{ color: hovNetCol }}>POC (Point of Control)</div>
                    )}
                    {!wingHover.vpIsPoc && wingHover.vpInVa && (
                      <div className="text-[9.5px] text-slate-300 font-semibold">Value Area (70%)</div>
                    )}
                    <div className="flex justify-between gap-3">
                      <span style={{ color: hovNetCol }}>Contracts Traded</span>
                      <span className="text-slate-100 font-semibold">
                        {fmtContracts(wingHover.vpVol ?? 0)}
                      </span>
                    </div>
                    {typeof wingHover.vpCandles === 'number' && (
                      <div className="pt-1 mt-1 border-t border-slate-800 text-[9.5px] text-slate-400">
                        Window: {wingHover.vpTfLabel} · {wingHover.vpCandles} bars
                      </div>
                    )}
                  </div>
                );
              }
              return (
                <div className="space-y-0.5">
                  {wingHover.vpInVa && (
                    <div className="text-[9.5px] text-slate-300 font-semibold">Value Area (70%)</div>
                  )}
                  <div className="flex justify-between gap-3">
                    <span style={{ color: hovPutCol }}>+Δ (Positive)</span>
                    <span className="text-slate-100 font-semibold">
                      +{fmtContracts(pVal)}
                    </span>
                  </div>
                  <div className="flex justify-between gap-3">
                    <span style={{ color: hovCallCol }}>−Δ (Negative)</span>
                    <span className="text-slate-100 font-semibold">
                      −{fmtContracts(nVal)}
                    </span>
                  </div>
                  <div className="flex justify-between gap-3">
                    <span style={{ color: dVal >= 0 ? hovPutCol : hovCallCol }}>Net Δ</span>
                    <span className="text-slate-100 font-semibold">
                      {dVal >= 0 ? '+' : '−'}
                      {fmtContracts(dVal)}
                    </span>
                  </div>
                  {typeof wingHover.vpCandles === 'number' && (
                    <div className="pt-1 mt-1 border-t border-slate-800 text-[9.5px] text-slate-400">
                      Window: {wingHover.vpTfLabel} · {wingHover.vpCandles} bars
                    </div>
                  )}
                </div>
              );
            }
            return (
              <div className="space-y-0.5">
                {wingHover.isCw && <div className="text-[9.5px] font-semibold" style={{ color: hovCallCol }}>Call Wall</div>}
                {wingHover.isPw && <div className="text-[9.5px] font-semibold" style={{ color: hovPutCol }}>Put Wall</div>}
                {wingHover.isFlip && <div className="text-[9.5px] font-semibold" style={{ color: hovNetCol }}>Gamma Flip</div>}
                {wingHover.isPeakPosDex && <div className="text-[9.5px] font-semibold" style={{ color: hovPutCol }}>Peak +DEX</div>}
                {wingHover.isPeakNegDex && <div className="text-[9.5px] font-semibold" style={{ color: hovCallCol }}>Peak -DEX</div>}
                {wingHover.isSpot && <div className="text-[9.5px] text-sky-400 font-semibold">Nearest to Spot</div>}
                {wingHover.putVal !== null && (
                  <div className="flex justify-between gap-3">
                    <span style={{ color: hovPutCol }}>{wingHover.metric === 'gex' ? 'Put Gamma' : '- Delta (Put)'}</span>
                    <span className="text-slate-100">{fmtCompactMoney(wingHover.putVal)}</span>
                  </div>
                )}
                {wingHover.callVal !== null && (
                  <div className="flex justify-between gap-3">
                    <span style={{ color: hovCallCol }}>{wingHover.metric === 'gex' ? 'Call Gamma' : '+ Delta (Call)'}</span>
                    <span className="text-slate-100">{fmtCompactMoney(wingHover.callVal)}</span>
                  </div>
                )}
                <div className="flex justify-between gap-3">
                  <span style={{ color: hovNetCol }}>{wingHover.metric === 'gex' ? 'Net Gamma' : 'Net Delta'}</span>
                  <span className="text-slate-100 font-semibold">{fmtCompactMoney(wingHover.netVal)}</span>
                </div>
                <div className="flex justify-between gap-3 pt-1 mt-1 border-t border-slate-800 text-slate-400">
                  <span>OI C:{wingHover.callOi.toLocaleString()} P:{wingHover.putOi.toLocaleString()}</span>
                  {wingHover.confPct !== null && (
                    <span className={wingHover.confPct >= 85 ? 'text-emerald-400' : wingHover.confPct >= 70 ? 'text-sky-400' : 'text-amber-400'}>
                      {wingHover.confPct.toFixed(0)}%
                    </span>
                  )}
                </div>
              </div>
            );
          })()}
        </div>
      )}
    </div>
  );
}
