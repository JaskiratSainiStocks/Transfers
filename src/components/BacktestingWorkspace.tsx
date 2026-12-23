import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  BarChart3,
  Calendar,
  CheckCircle2,
  Code2,
  Columns,
  Crosshair,
  Download,
  Eye,
  FileJson,
  HelpCircle,
  History,
  Layers,
  Pause,
  Play,
  Plus,
  Printer,
  RotateCcw,
  Send,
  Settings,
  ShieldAlert,
  SkipBack,
  SkipForward,
  Sliders,
  Sparkles,
  TrendingDown,
  TrendingUp,
  Upload,
  X,
} from 'lucide-react';
import {
  getTickSize,
  type AiRunReview,
  type AiTradeReviewItem,
  type BacktestAvailabilityResponse,
  type BacktestChartMarker,
  type BacktestRunResult,
  type BacktestSessionResponse,
  type BacktestTrade,
  type ChartPriceLine,
  type ChartTimezone,
  type FillAssumption,
  type GexKeyLevel,
  type GexStrikeRow,
  type HistoricalGreekProfile,
  type MultiTpLevel,
  type OrderflowCandle,
  type OrderflowTimeframe,
  type TradeSnapshotContext,
} from '../lib/quantMath';
import { MARKET_CATALOG } from '../lib/marketCatalog';
import { formatZoneStamp, getEtParts, getFuturesSessionDayKey, getTimezoneSuffix } from './chart/chartTimeAndSession';
import { runMonteCarloAsync, type MonteCarloSummary } from '../lib/quantWorkerClient';
import { TradeAnalyticsPanel } from './TradeAnalyticsPanel';
import {
  analyzeWalkForwardAndGex,
  extractRulesFromPineCode,
  matchGreekProfileForCandle,
  resolveGreekProfileAtTimestamp,
  runParameterSensitivityMatrix,
  runPineScriptAutoBacktest,
  runSlippageStressCurve,
  runStrategyGridOptimizer,
  summarizeRunFromTrades,
  type ExecutionStressConfig,
  type OptimizerCandidate,
  type ParameterSensitivityCell,
  type SignalDebugBar,
  type SlippageStressPoint,
} from './BacktestEngine';
import {
  loadSavedPineIndicators,
  parsePineHeader,
  savePineIndicators,
} from '../lib/pineV5Engine';
import {
  OrderflowFootprintChart,
  type ChartDrawing,
  type ChartPositionZone,
  type FixedVpRange,
} from './OrderflowFootprintChart';

const BT_RUNS_STORAGE_KEY = 'deepgex_backtest_runs_v1';
const PINE_VERSIONS_STORAGE_KEY = 'deepgex_pine_versions_v1';
const SETUP_TAGS = ['Untagged', 'Absorption', 'GEX Bounce', 'Flip Break', 'Trend', 'Imbalance'];

interface PineVersionSnapshot {
  id: string;
  label: string;
  createdAt: number;
  code: string;
}

function loadPineVersions(): PineVersionSnapshot[] {
  try {
    const raw = localStorage.getItem(PINE_VERSIONS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function computeLineDiff(oldCode: string, newCode: string): Array<{ kind: 'same' | 'add' | 'del'; text: string }> {
  const a = oldCode.split(/\r?\n/);
  const b = newCode.split(/\r?\n/);
  const rows: Array<{ kind: 'same' | 'add' | 'del'; text: string }> = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      rows.push({ kind: 'same', text: b[j] });
      i++;
      j++;
    } else if (j < b.length && (i >= a.length || a.slice(i + 1, i + 4).includes(b[j]) === false)) {
      if (i < a.length && !b.slice(j + 1, j + 4).includes(a[i])) {
        rows.push({ kind: 'del', text: a[i] });
        rows.push({ kind: 'add', text: b[j] });
        i++;
        j++;
      } else {
        rows.push({ kind: 'add', text: b[j] });
        j++;
      }
    } else if (i < a.length) {
      rows.push({ kind: 'del', text: a[i] });
      i++;
    }
  }
  return rows;
}

function buildHistoricalGexOverlay(greek: HistoricalGreekProfile | null): {
  gexLevels: GexStrikeRow[];
  gexKeyLevels: GexKeyLevel[];
} {
  if (!greek) return { gexLevels: [], gexKeyLevels: [] };
  const keyLevels: GexKeyLevel[] = [];
  const netGex = greek.net_gex ?? 0;
  const netDex = greek.net_dex ?? 0;

  if (greek.call_wall_nq !== null && Number.isFinite(greek.call_wall_nq) && greek.call_wall_nq > 0) {
    keyLevels.push({
      kind: 'CALL_WALL',
      strike: greek.call_wall_nq,
      underlying_strike: greek.call_wall_nq,
      gex: Math.max(Math.abs(netGex) * 0.45, 5_000_000),
      dex: Math.max(netDex * 0.35, 0),
      confidence_pct: greek.mode === 'vault_exact' ? 92 : 78,
      status: 'ACTIVE',
      tests_count: 0,
      first_hit_ts: null,
      absorbed_at_ts: null,
      volume_at_level: 0,
    });
  }
  if (greek.put_wall_nq !== null && Number.isFinite(greek.put_wall_nq) && greek.put_wall_nq > 0) {
    keyLevels.push({
      kind: 'PUT_WALL',
      strike: greek.put_wall_nq,
      underlying_strike: greek.put_wall_nq,
      gex: -Math.max(Math.abs(netGex) * 0.45, 5_000_000),
      dex: Math.min(netDex * 0.35, 0),
      confidence_pct: greek.mode === 'vault_exact' ? 92 : 78,
      status: 'ACTIVE',
      tests_count: 0,
      first_hit_ts: null,
      absorbed_at_ts: null,
      volume_at_level: 0,
    });
  }
  if (greek.gamma_flip_nq !== null && Number.isFinite(greek.gamma_flip_nq) && greek.gamma_flip_nq > 0) {
    keyLevels.push({
      kind: 'GAMMA_FLIP',
      strike: greek.gamma_flip_nq,
      underlying_strike: greek.gamma_flip_nq,
      gex: netGex * 0.12,
      dex: netDex * 0.12,
      confidence_pct: greek.mode === 'vault_exact' ? 88 : 74,
      status: 'ACTIVE',
      tests_count: 0,
      first_hit_ts: null,
      absorbed_at_ts: null,
      volume_at_level: 0,
    });
  }

  let rows: GexStrikeRow[] = Array.isArray(greek.strike_rows) ? greek.strike_rows : [];
  if (rows.length === 0 && keyLevels.length > 0) {
    const synth: GexStrikeRow[] = [];
    if (greek.put_wall_nq !== null && greek.put_wall_nq > 0) {
      synth.push({
        strike: greek.put_wall_nq,
        nq_strike: greek.put_wall_nq,
        call_oi: 0,
        put_oi: 5000,
        gex: -Math.max(Math.abs(netGex) * 0.45, 5_000_000),
        dex: netDex !== 0 ? netDex * 0.35 : -3_000_000,
      });
    }
    if (greek.gamma_flip_nq !== null && greek.gamma_flip_nq > 0) {
      synth.push({
        strike: greek.gamma_flip_nq,
        nq_strike: greek.gamma_flip_nq,
        call_oi: 2500,
        put_oi: 2500,
        gex: netGex * 0.15,
        dex: netDex * 0.15,
      });
    }
    if (greek.call_wall_nq !== null && greek.call_wall_nq > 0) {
      synth.push({
        strike: greek.call_wall_nq,
        nq_strike: greek.call_wall_nq,
        call_oi: 5000,
        put_oi: 0,
        gex: Math.max(Math.abs(netGex) * 0.45, 5_000_000),
        dex: netDex !== 0 ? netDex * 0.35 : 3_000_000,
      });
    }
    rows = synth.sort((a, b) => a.nq_strike - b.nq_strike);
  }

  return { gexLevels: rows, gexKeyLevels: keyLevels };
}

const TF_BUCKET_MS: Partial<Record<OrderflowTimeframe, number>> = {
  '5m': 300_000,
  '15m': 900_000,
  '30m': 1_800_000,
  '1h': 3_600_000,
  '4h': 14_400_000,
  '1d': 86_400_000,
};

function aggregateCandlesForSplit(
  candles: OrderflowCandle[],
  targetTf: OrderflowTimeframe,
): OrderflowCandle[] {
  const stepMs = TF_BUCKET_MS[targetTf];
  if (!stepMs || candles.length === 0) return candles;
  const buckets = new Map<number, OrderflowCandle>();
  for (const bar of candles) {
    const bucketT = Math.floor(bar.t / stepMs) * stepMs;
    const cur = buckets.get(bucketT);
    if (!cur) {
      buckets.set(bucketT, {
        ...bar,
        t: bucketT,
        T: bucketT + stepMs - 1,
        levels: bar.levels.map((lv) => ({ ...lv })),
      });
    } else {
      cur.h = Math.max(cur.h, bar.h);
      cur.l = Math.min(cur.l, bar.l);
      cur.c = bar.c;
      cur.T = Math.max(cur.T, bar.T);
      cur.v += bar.v;
      cur.n += bar.n;
      cur.delta += bar.delta;
      if (cur.bidVol !== undefined && bar.bidVol !== undefined) cur.bidVol += bar.bidVol;
      if (cur.askVol !== undefined && bar.askVol !== undefined) cur.askVol += bar.askVol;
      const lvlMap = new Map(cur.levels.map((l) => [l.price, { ...l }]));
      for (const lv of bar.levels) {
        const existing = lvlMap.get(lv.price);
        if (!existing) {
          lvlMap.set(lv.price, { ...lv });
        } else {
          existing.bidVol += lv.bidVol;
          existing.askVol += lv.askVol;
          existing.totalVol += lv.totalVol;
          existing.delta += lv.delta;
        }
      }
      const mergedLevels = [...lvlMap.values()].sort((a, b) => a.price - b.price);
      let maxV = -1;
      let pocP = cur.pocPrice;
      for (const lv of mergedLevels) {
        if (lv.totalVol > maxV) {
          maxV = lv.totalVol;
          pocP = lv.price;
        }
      }
      cur.levels = mergedLevels;
      cur.pocPrice = pocP;
    }
  }
  return [...buckets.values()].sort((a, b) => a.t - b.t);
}

function computeBarTelemetrySnapshot(
  candles: OrderflowCandle[],
  barIdx: number,
  greek: HistoricalGreekProfile | null,
  tickSize: number,
): TradeSnapshotContext {
  if (!candles.length || barIdx < 0) return {};
  const slice = candles.slice(Math.max(0, barIdx - 48), barIdx + 1);
  const last = slice[slice.length - 1];
  let ema9 = slice[0].c;
  let ema21 = slice[0].c;
  let avgGain = 0;
  let avgLoss = 0;
  let cumV = 0;
  let cumPV = 0;
  let cvd = 0;
  const lastDay = getFuturesSessionDayKey(last.t);
  for (let i = 0; i < slice.length; i++) {
    const c = slice[i];
    ema9 = c.c * (2 / 10) + ema9 * (1 - 2 / 10);
    ema21 = c.c * (2 / 22) + ema21 * (1 - 2 / 22);
    if (i > 0) {
      const diff = c.c - slice[i - 1].c;
      avgGain = (avgGain * 13 + Math.max(diff, 0)) / 14;
      avgLoss = (avgLoss * 13 + Math.max(-diff, 0)) / 14;
    }
    const dStr = getFuturesSessionDayKey(c.t);
    if (dStr === lastDay) {
      const tp = (c.h + c.l + c.c) / 3;
      cumV += Math.max(c.v, 1);
      cumPV += tp * Math.max(c.v, 1);
      cvd += c.delta;
    }
  }
  const rs = avgLoss > 1e-8 ? avgGain / avgLoss : 10;
  const rsi14 = 100 - 100 / (1 + rs);
  const vwap = cumV > 0 ? cumPV / cumV : last.c;

  // Rolling VP (POC / VAH / VAL)
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  for (const b of slice) {
    lo = Math.min(lo, b.l);
    hi = Math.max(hi, b.h);
  }
  const span = Math.max(hi - lo, tickSize * 4, 1e-4);
  const binCount = 36;
  const step = span / binCount;
  const bins = new Float64Array(binCount);
  for (const b of slice) {
    if (b.levels.length) {
      for (const lv of b.levels) {
        const bi = Math.min(binCount - 1, Math.max(0, Math.floor((lv.price - lo) / step)));
        bins[bi] += Math.max(lv.totalVol, 0);
      }
    } else {
      const bLo = Math.max(0, Math.floor((b.l - lo) / step));
      const bHi = Math.min(binCount - 1, Math.floor((b.h - lo) / step));
      const per = Math.max(b.v, 1) / Math.max(1, bHi - bLo + 1);
      for (let bi = bLo; bi <= bHi; bi++) bins[bi] += per;
    }
  }
  let pocIdx = 0;
  let maxV = 0;
  let sumV = 0;
  for (let i = 0; i < binCount; i++) {
    sumV += bins[i];
    if (bins[i] > maxV) {
      maxV = bins[i];
      pocIdx = i;
    }
  }
  let vaLo = pocIdx;
  let vaHi = pocIdx;
  let vaAcc = bins[pocIdx];
  const vaTarget = sumV * 0.7;
  while (vaAcc < vaTarget && (vaLo > 0 || vaHi < binCount - 1)) {
    const lV = vaLo > 0 ? bins[vaLo - 1] : -1;
    const hV = vaHi < binCount - 1 ? bins[vaHi + 1] : -1;
    if (hV >= lV && vaHi < binCount - 1) {
      vaHi++;
      vaAcc += bins[vaHi];
    } else if (vaLo > 0) {
      vaLo--;
      vaAcc += bins[vaLo];
    } else break;
  }

  return {
    poc: Number((lo + (pocIdx + 0.5) * step).toFixed(2)),
    vah: Number((lo + (vaHi + 0.5) * step).toFixed(2)),
    val: Number((lo + (vaLo + 0.5) * step).toFixed(2)),
    vwap: Number(vwap.toFixed(2)),
    delta: Math.round(last.delta),
    cvd: Math.round(cvd),
    ema9: Number(ema9.toFixed(2)),
    ema21: Number(ema21.toFixed(2)),
    rsi14: Number(rsi14.toFixed(1)),
    callWall: greek?.call_wall_nq ?? null,
    putWall: greek?.put_wall_nq ?? null,
    gammaFlip: greek?.gamma_flip_nq ?? null,
  };
}

function loadStoredRuns(): BacktestRunResult[] {
  try {
    const raw = localStorage.getItem(BT_RUNS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export type BacktestSubTab = 'manual' | 'ai_pine' | 'auto_pine' | 'results' | 'monte_carlo' | 'walk_forward';

interface BacktestingWorkspaceProps {
  symbol: string;
  onSymbolChange?: (symbol: string) => void;
  onOpenAiSettings?: () => void;
  cloudRuns?: BacktestRunResult[];
  onSaveRunToCloud?: (run: BacktestRunResult) => void;
  onDeleteRunFromCloud?: (runId: string) => void;
  cloudDrawingsBySym?: Record<string, ChartDrawing[]>;
  cloudFixedVpBySym?: Record<string, FixedVpRange | null>;
  onCloudChartStateChange?: (symbol: string, drawings: ChartDrawing[], fixedVp: FixedVpRange | null) => void;
  cloudPrefs?: Record<string, unknown>;
  onCloudPrefsChange?: (prefs: Record<string, unknown>) => void;
  timezone?: ChartTimezone;
  onTimezoneChange?: (tz: ChartTimezone) => void;
}

interface AiChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  missingQuestions?: string[];
  quickSuggestions?: string[];
}

interface AiPineResponse {
  status: 'needs_info' | 'ready';
  assistantMessage: string;
  missingQuestions: string[];
  quickSuggestions: string[];
  name: string;
  summary: string;
  pineCode: string;
  longConditions: string[];
  shortConditions: string[];
  tpTarget?: string;
  stopLossPct: number;
  takeProfitPct: number;
  stopLossTicks: number;
  takeProfitTicks: number;
}

const BT_TIMEFRAMES: OrderflowTimeframe[] = ['1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w', '1M'];

function buildHalfCandle(bar: OrderflowCandle, tickSize: number): OrderflowCandle {
  const halfClose = Number((bar.o + (bar.c - bar.o) * 0.5).toFixed(2));
  const upperExcursion = Math.max(0, bar.h - bar.o);
  const lowerExcursion = Math.max(0, bar.o - bar.l);
  const halfHigh = Number(Math.max(bar.o, halfClose, bar.o + upperExcursion * 0.6).toFixed(2));
  const halfLow = Number(Math.min(bar.o, halfClose, bar.o - lowerExcursion * 0.6).toFixed(2));
  const clampedHigh = Math.min(bar.h, Math.max(halfHigh, bar.o, halfClose));
  const clampedLow = Math.max(bar.l, Math.min(halfLow, bar.o, halfClose));
  const loBound = clampedLow - tickSize;
  const hiBound = clampedHigh + tickSize;
  const subLevels = bar.levels
    .filter((lv) => lv.price >= loBound && lv.price <= hiBound)
    .map((lv) => {
      const bidVol = Math.max(0, Math.round(lv.bidVol * 0.5));
      const askVol = Math.max(0, Math.round(lv.askVol * 0.5));
      const totalVol = Math.max(1, bidVol + askVol);
      return {
        ...lv,
        bidVol,
        askVol,
        totalVol,
        delta: askVol - bidVol,
      };
    });
  let pocPrice = halfClose;
  let maxLv = -1;
  for (const lv of subLevels) {
    if (lv.totalVol > maxLv) {
      maxLv = lv.totalVol;
      pocPrice = lv.price;
    }
  }
  return {
    ...bar,
    T: Math.round(bar.t + Math.max(1, (bar.T - bar.t) * 0.5)),
    h: clampedHigh,
    l: clampedLow,
    c: halfClose,
    v: Math.max(1, Math.round(bar.v * 0.5)),
    n: Math.max(1, Math.round(bar.n * 0.5)),
    delta: Math.round(bar.delta * 0.5),
    bidVol: bar.bidVol !== undefined ? Math.round(bar.bidVol * 0.5) : undefined,
    askVol: bar.askVol !== undefined ? Math.round(bar.askVol * 0.5) : undefined,
    pocPrice,
    levels: subLevels,
  };
}

function fmtMoney(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const sign = v > 0 ? '+' : v < 0 ? '-' : '';
  const abs = Math.abs(v);
  if (abs >= 1_000_000_000) return `${sign}$${(abs / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1)}k`;
  return `${sign}$${abs.toFixed(0)}`;
}

function fmtSignedDollars(v: number): string {
  if (!Number.isFinite(v)) return '$0.00';
  const sign = v > 0 ? '+' : v < 0 ? '-' : '';
  return `${sign}$${Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function BacktestingWorkspace({
  symbol,
  onSymbolChange,
  onOpenAiSettings,
  cloudRuns,
  onSaveRunToCloud,
  onDeleteRunFromCloud,
  cloudDrawingsBySym,
  cloudFixedVpBySym,
  onCloudChartStateChange,
  cloudPrefs,
  onCloudPrefsChange,
  timezone = 'ET',
  onTimezoneChange,
}: BacktestingWorkspaceProps) {
  const [subTab, setSubTab] = useState<BacktestSubTab>('manual');
  const [aiProvidersStatus, setAiProvidersStatus] = useState<{
    anyConfigured: boolean;
    defaultProvider: string | null;
    configured: { gemini: boolean; openai: boolean; anthropic: boolean };
  } | null>(null);
  const [aiNeedsKeyAlert, setAiNeedsKeyAlert] = useState<boolean>(false);
  const getPreferredAiProvider = () => {
    try {
      return localStorage.getItem('deepgex_ai_provider_v1') || 'auto';
    } catch {
      return 'auto';
    }
  };
  useEffect(() => {
    let active = true;
    fetch('/api/ai/providers-status')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (active && data) setAiProvidersStatus(data);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [subTab]);

  // Availability & Session State
  const [availability, setAvailability] = useState<BacktestAvailabilityResponse | null>(null);
  const [availLoading, setAvailLoading] = useState<boolean>(false);
  const [availError, setAvailError] = useState<string>('');

  const [timeframe, setTimeframe] = useState<OrderflowTimeframe>('15m');
  const [startDate, setStartDate] = useState<string>('');
  const [endDate, setEndDate] = useState<string>('');
  const [bucketStep, setBucketStep] = useState<number>(0);

  const [session, setSession] = useState<BacktestSessionResponse | null>(null);
  const [sessionLoading, setSessionLoading] = useState<boolean>(false);
  const [sessionError, setSessionError] = useState<string>('');

  // Manual Backtester Replay & Execution State
  const [pickerOpen, setPickerOpen] = useState<boolean>(true);
  const [replayIdx, setReplayIdx] = useState<number>(40);
  const [stepMode, setStepMode] = useState<0.5 | 1>(1);
  const [halfPhase, setHalfPhase] = useState<0 | 1>(0);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [playSpeed, setPlaySpeed] = useState<1 | 5 | 20>(1);
  const [candleLimit, setCandleLimit] = useState<number>(28);
  const [initialCapital, setInitialCapital] = useState<number>(100_000);
  const [orderQty, setOrderQty] = useState<number>(1);

  const [openPosition, setOpenPosition] = useState<{
    side: 'LONG' | 'SHORT';
    qty: number;
    initialQty: number;
    entryTime: number;
    entryPrice: number;
    enteredInHalfPhase?: boolean;
    slPrice: number | null;
    tpLevels: MultiTpLevel[];
    beMoved?: boolean;
    slTicks: number;
    tpTicks: number;
    maePoints: number;
    mfePoints: number;
    greekAtEntry: HistoricalGreekProfile | null;
    entryContext?: TradeSnapshotContext;
  } | null>(null);
  const [manualTrades, setManualTrades] = useState<BacktestTrade[]>([]);
  const [manualMarkers, setManualMarkers] = useState<BacktestChartMarker[]>([]);

  // Part 1.6, 2.1, 2.2, 2.4, 4.1 Manual Replay Upgrades
  const [manualSplitView, setManualSplitView] = useState<boolean>(false);
  const [manualSplitTf, setManualSplitTf] = useState<OrderflowTimeframe>('1h');
  const [manualSyncHoverTs, setManualSyncHoverTs] = useState<number | null>(null);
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
  const [pendingOrders, setPendingOrders] = useState<
    Array<{
      id: string;
      side: 'LONG' | 'SHORT';
      orderType: 'LIMIT' | 'STOP';
      price: number;
      qty: number;
      createdBarT: number;
    }>
  >([]);
  const [pendingOrderType, setPendingOrderType] = useState<'LIMIT' | 'STOP'>('LIMIT');
  const [pendingOrderSide, setPendingOrderSide] = useState<'LONG' | 'SHORT'>('LONG');
  const [pendingOrderPriceInput, setPendingOrderPriceInput] = useState<string>('');
  const [pendingClickMode, setPendingClickMode] = useState<boolean>(false);
  const [jumpToBarActive, setJumpToBarActive] = useState<boolean>(false);

  // Execution Stress & HTF Confluence Controls
  const [spreadTicks, setSpreadTicks] = useState<number>(0.5);
  const [slippageTicks, setSlippageTicks] = useState<number>(0.5);
  const [commissionPerSide, setCommissionPerSide] = useState<number>(2.5);
  const [fillAssumption, setFillAssumption] = useState<FillAssumption>('conservative');
  const [htfTimeframe, setHtfTimeframe] = useState<OrderflowTimeframe | 'none'>('none');

  // Part 3.1 / 3.2 / 3.4 Auto Backtest Exits, Grid Optimizer & Rule Inspector State
  const [overrideTrailTicks, setOverrideTrailTicks] = useState<string>('');
  const [overrideBeTicks, setOverrideBeTicks] = useState<string>('');
  const [overrideExitEod, setOverrideExitEod] = useState<boolean>(false);
  const [overrideCooldownBars, setOverrideCooldownBars] = useState<string>('');
  const [overrideMaxPerDay, setOverrideMaxPerDay] = useState<string>('');
  const [optimizerResults, setOptimizerResults] = useState<OptimizerCandidate[]>([]);
  const [optimizerOpen, setOptimizerOpen] = useState<boolean>(false);
  const [inspectedAutoTradeId, setInspectedAutoTradeId] = useState<string | null>(null);
  const [autoDebugBars, setAutoDebugBars] = useState<SignalDebugBar[]>([]);
  const [inspectedBarDebug, setInspectedBarDebug] = useState<SignalDebugBar | null>(null);

  // Portfolio Backtest, PineScript Versions/Diff & No-Code Rule Builder (#81, #86, #87)
  const [portfolioSymbols, setPortfolioSymbols] = useState<string[]>([symbol]);
  const [portfolioRunning, setPortfolioRunning] = useState<boolean>(false);
  const [portfolioBreakdown, setPortfolioBreakdown] = useState<
    Array<{ symbol: string; trades: number; winRatePct: number; profitFactor: number; netPnl: number }>
  >([]);
  const [pineVersions, setPineVersions] = useState<PineVersionSnapshot[]>(() => loadPineVersions());
  const [versionsOpen, setVersionsOpen] = useState<boolean>(false);
  const [diffSnapshotId, setDiffSnapshotId] = useState<string | null>(null);
  const [ruleBuilderOpen, setRuleBuilderOpen] = useState<boolean>(false);
  const [ruleBuilderSide, setRuleBuilderSide] = useState<'LONG' | 'SHORT'>('LONG');

  // Smart Conversational AI PineScript Creator State
  const [aiInput, setAiInput] = useState<string>('');
  const [aiMessages, setAiMessages] = useState<AiChatMessage[]>([]);
  const [aiGenerating, setAiGenerating] = useState<boolean>(false);
  const [aiError, setAiError] = useState<string>('');
  const [aiDraft, setAiDraft] = useState<AiPineResponse | null>(null);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);

  // Pure PineScript Code Auto Backtest State (no preset strategy)
  const [pineName, setPineName] = useState<string>('');
  const [pineCode, setPineCode] = useState<string>('');
  const [autoMarkers, setAutoMarkers] = useState<BacktestChartMarker[]>([]);
  const [autoError, setAutoError] = useState<string>('');

  // Shared Backtest Results Ledger, AI Coach, Replay Modal & Comparison State
  const [runs, setRuns] = useState<BacktestRunResult[]>(() => loadStoredRuns());
  const [activeRunId, setActiveRunId] = useState<string>(() => loadStoredRuns()[0]?.id || '');
  const [mcIterations, setMcIterations] = useState<1000 | 2000 | 5000 | 10000>(10000);
  const [mcRuinFloorPct, setMcRuinFloorPct] = useState<20 | 25 | 35 | 50>(25);
  const [monteCarlo, setMonteCarlo] = useState<MonteCarloSummary | null>(null);
  const [mcComputing, setMcComputing] = useState<boolean>(false);
  const [stressCurve, setStressCurve] = useState<{ runId: string; rows: SlippageStressPoint[] } | null>(null);
  const [sensitivityGrid, setSensitivityGrid] = useState<{ runId: string; cells: ParameterSensitivityCell[] } | null>(null);
  const [aiReviewLoading, setAiReviewLoading] = useState<boolean>(false);
  const [aiReviewError, setAiReviewError] = useState<string>('');
  const [expandedTradeReviewId, setExpandedTradeReviewId] = useState<string | null>(null);
  const [compareRunIds, setCompareRunIds] = useState<string[]>([]);
  const [replayModalState, setReplayModalState] = useState<{
    trade: BacktestTrade;
    run: BacktestRunResult;
    candles: OrderflowCandle[];
    greeks: HistoricalGreekProfile[];
    loading: boolean;
    error: string;
  } | null>(null);
  const importJsonRef = useRef<HTMLInputElement | null>(null);

  const tickSize = useMemo(() => getTickSize(symbol), [symbol]);
  const stressConfig = useMemo<ExecutionStressConfig>(
    () => ({
      spreadTicks: Math.max(0, spreadTicks),
      slippageTicks: Math.max(0, slippageTicks),
      commissionPerSide: Math.max(0, commissionPerSide),
    }),
    [spreadTicks, slippageTicks, commissionPerSide],
  );

  const handleSymbolCloudChartStateChange = useMemo(() => {
    if (!onCloudChartStateChange) return undefined;
    return (_s: string, d: ChartDrawing[], vp: FixedVpRange | null) =>
      onCloudChartStateChange(symbol, d, vp);
  }, [onCloudChartStateChange, symbol]);

  useEffect(() => {
    try {
      localStorage.setItem(BT_RUNS_STORAGE_KEY, JSON.stringify(runs.slice(0, 30)));
    } catch {
      // ignore quota
    }
  }, [runs]);

  useEffect(() => {
    try {
      localStorage.setItem(PINE_VERSIONS_STORAGE_KEY, JSON.stringify(pineVersions.slice(0, 25)));
    } catch {
      // ignore
    }
  }, [pineVersions]);

  useEffect(() => {
    setPortfolioSymbols((prev) => (prev.includes(symbol) ? prev : [symbol, ...prev.slice(0, 3)]));
  }, [symbol]);

  useEffect(() => {
    if (!cloudRuns || cloudRuns.length === 0) return;
    setRuns((prev) => {
      const byId = new Map(prev.map((r) => [r.id, r]));
      let changed = false;
      for (const cr of cloudRuns) {
        if (!cr?.id) continue;
        const cur = byId.get(cr.id);
        if (!cur || cur.trades.length !== cr.trades.length || Boolean(cur.aiReview) !== Boolean(cr.aiReview)) {
          byId.set(cr.id, cr);
          changed = true;
        }
      }
      if (!changed) return prev;
      return [...byId.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 30);
    });
  }, [cloudRuns]);

  const parsedPinePreview = useMemo(() => extractRulesFromPineCode(pineCode), [pineCode]);

  useEffect(() => {
    if (chatScrollRef.current) {
      chatScrollRef.current.scrollTop = chatScrollRef.current.scrollHeight;
    }
  }, [aiMessages, aiGenerating]);

  // Fetch verified available days whenever symbol changes
  useEffect(() => {
    let cancelled = false;
    setAvailLoading(true);
    setAvailError('');
    setSession(null);
    setPickerOpen(true);
    setIsPlaying(false);
    setOpenPosition(null);
    setManualTrades([]);
    setManualMarkers([]);

    fetch(`/api/backtest/availability?symbol=${encodeURIComponent(symbol)}`)
      .then(async (res) => {
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        return data as BacktestAvailabilityResponse;
      })
      .then((avail) => {
        if (cancelled) return;
        setAvailability(avail);
        const days = avail.available_days;
        const tfWin = avail.timeframes.find((w) => w.timeframe === timeframe) || avail.timeframes[2];
        const minDay = tfWin?.earliest_date || avail.earliest_date || '';
        const scopedDays = days.filter((d) => (!minDay || d >= minDay) && (!avail.latest_date || d <= avail.latest_date));
        const end = scopedDays[scopedDays.length - 1] || avail.latest_date || '';
        const startIdx = Math.max(0, scopedDays.length - 10);
        const start = scopedDays[startIdx] || end;
        setStartDate(start);
        setEndDate(end);
      })
      .catch((err) => {
        if (!cancelled) setAvailError(err instanceof Error ? err.message : 'Unable to check available dates');
      })
      .finally(() => {
        if (!cancelled) setAvailLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [symbol]);

  const scopedAvailableDays = useMemo(() => {
    if (!availability) return [] as string[];
    const tfWin = availability.timeframes.find((t) => t.timeframe === timeframe);
    const minD = tfWin?.earliest_date || availability.earliest_date;
    const maxD = tfWin?.latest_date || availability.latest_date;
    return availability.available_days.filter((d) => (!minD || d >= minD) && (!maxD || d <= maxD));
  }, [availability, timeframe]);

  useEffect(() => {
    if (!scopedAvailableDays.length) return;
    if (!scopedAvailableDays.includes(endDate)) {
      setEndDate(scopedAvailableDays[scopedAvailableDays.length - 1]);
    }
    if (!scopedAvailableDays.includes(startDate)) {
      const idx = Math.max(0, scopedAvailableDays.length - 10);
      setStartDate(scopedAvailableDays[idx]);
    }
  }, [scopedAvailableDays]);

  const applyQuickWindow = (tradingDays: number) => {
    if (!scopedAvailableDays.length) return;
    const endIdx = scopedAvailableDays.length - 1;
    const startIdx = Math.max(0, endIdx - tradingDays + 1);
    setStartDate(scopedAvailableDays[startIdx]);
    setEndDate(scopedAvailableDays[endIdx]);
  };

  const loadBacktestSession = useCallback(
    async (customStart?: string, customEnd?: string, tfOverride?: OrderflowTimeframe, forceRefresh = false) => {
      const sDate = customStart || startDate;
      const eDate = customEnd || endDate;
      const effTf = tfOverride || timeframe;
      if (!sDate || !eDate) return null;
      const orderedStart = sDate <= eDate ? sDate : eDate;
      const orderedEnd = sDate <= eDate ? eDate : sDate;
      setSessionLoading(true);
      setSessionError('');
      try {
        const url = `/api/backtest/session?symbol=${encodeURIComponent(symbol)}&start=${encodeURIComponent(orderedStart)}&end=${encodeURIComponent(orderedEnd)}&timeframe=${encodeURIComponent(effTf)}&bucket=${bucketStep}${forceRefresh ? '&refresh=1' : ''}`;
        const res = await fetch(url);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        const sess = data as BacktestSessionResponse;
        setSession(sess);
        setPickerOpen(false);
        setIsPlaying(false);
        setHalfPhase(0);
        setOpenPosition(null);
        setManualTrades([]);
        setManualMarkers([]);
        setReplayIdx(Math.min(Math.max(16, Math.floor(sess.candles.length * 0.25)), Math.max(sess.candles.length - 1, 0)));
        return sess;
      } catch (err) {
        setSessionError(err instanceof Error ? err.message : 'Failed to load historical session');
        return null;
      } finally {
        setSessionLoading(false);
      }
    },
    [symbol, startDate, endDate, timeframe, bucketStep],
  );

  // Seamless Timeframe Switcher (preserves replay cursor timestamp, open position & trades without forcing a picker reload)
  const handleTimeframeChange = useCallback(
    async (newTf: OrderflowTimeframe) => {
      setTimeframe(newTf);
      setIsPlaying(false);
      if (!session || !startDate || !endDate) return;

      const tfWin = availability?.timeframes.find((t) => t.timeframe === newTf);
      const minD = tfWin?.earliest_date || availability?.earliest_date || '';
      const maxD = tfWin?.latest_date || availability?.latest_date || '';
      const tfScopedDays = availability
        ? availability.available_days.filter((d) => (!minD || d >= minD) && (!maxD || d <= maxD))
        : [];
      let effStart = startDate <= endDate ? startDate : endDate;
      let effEnd = startDate <= endDate ? endDate : startDate;
      if (tfScopedDays.length > 0) {
        if (!tfScopedDays.includes(effEnd)) effEnd = tfScopedDays[tfScopedDays.length - 1];
        if (!tfScopedDays.includes(effStart) || effStart > effEnd) {
          effStart = tfScopedDays[Math.max(0, tfScopedDays.length - 10)];
        }
        if (effStart !== startDate) setStartDate(effStart);
        if (effEnd !== endDate) setEndDate(effEnd);
      }

      const anchorTs = session.candles[replayIdx]?.t ?? null;
      const orderedStart = effStart <= effEnd ? effStart : effEnd;
      const orderedEnd = effStart <= effEnd ? effEnd : effStart;
      setSessionLoading(true);
      setSessionError('');
      try {
        const url = `/api/backtest/session?symbol=${encodeURIComponent(symbol)}&start=${encodeURIComponent(orderedStart)}&end=${encodeURIComponent(orderedEnd)}&timeframe=${encodeURIComponent(newTf)}&bucket=${bucketStep}`;
        const res = await fetch(url);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        const sess = data as BacktestSessionResponse;
        setSession(sess);
        setHalfPhase(0);
        if (sess.candles.length > 0) {
          if (anchorTs !== null) {
            let bestIdx = 0;
            for (let i = 0; i < sess.candles.length; i++) {
              if (sess.candles[i].t <= anchorTs) bestIdx = i;
              else break;
            }
            setReplayIdx(bestIdx);
          } else {
            setReplayIdx(Math.min(Math.max(16, Math.floor(sess.candles.length * 0.25)), sess.candles.length - 1));
          }
        }
      } catch (err) {
        setSessionError(err instanceof Error ? err.message : 'Failed to switch timeframe');
      } finally {
        setSessionLoading(false);
      }
    },
    [session, startDate, endDate, replayIdx, symbol, bucketStep, availability],
  );

  const pointMultiplier = session?.point_multiplier || availability?.point_multiplier || 1;

  const replayCandles = useMemo(() => {
    if (!session) return [];
    const slice = session.candles.slice(0, Math.max(1, replayIdx + 1));
    if (halfPhase === 1 && slice.length > 0) {
      const copy = [...slice];
      copy[copy.length - 1] = buildHalfCandle(copy[copy.length - 1], tickSize);
      return copy;
    }
    return slice;
  }, [session, replayIdx, halfPhase, tickSize]);

  const currentReplayBar = replayCandles[replayCandles.length - 1] || null;

  const currentGreekProfile = useMemo(() => {
    if (!session || !currentReplayBar) return null;
    return resolveGreekProfileAtTimestamp(
      currentReplayBar.T || currentReplayBar.t,
      session.greeks_timeline,
      session.intraday_gex_frames,
    );
  }, [session, currentReplayBar]);

  const sessionDepthFrames = useMemo(() => {
    const raw = session?.depth_frames;
    if (!raw || !raw.length) return undefined;
    return raw.map((f) => {
      const bids = f.bids.map(([price, size]) => ({ price, size }));
      const asks = f.asks.map(([price, size]) => ({ price, size }));
      const bestBid = bids.length ? bids[0].price : 0;
      const bestAsk = asks.length ? asks[0].price : 0;
      const mid =
        bestBid > 0 && bestAsk > 0 ? (bestBid + bestAsk) * 0.5 : bestBid > 0 ? bestBid : bestAsk;
      return { t: f.t, mid, bids, asks };
    });
  }, [session?.depth_frames]);

  const snapPrice = useCallback(
    (raw: number) => Number((Math.round(raw / tickSize) * tickSize).toFixed(tickSize >= 0.1 ? 2 : 4)),
    [tickSize],
  );

  const closeManualPosition = useCallback(
    (
      exitPrice: number,
      exitTime: number,
      reason: BacktestTrade['reason'],
      finalMae?: number,
      finalMfe?: number,
      closeQtyOverride?: number,
      keepRemainingOpen?: boolean,
    ) => {
      if (!openPosition) return;
      const qtyClosed = closeQtyOverride ?? openPosition.qty;
      const adversePerSidePts = (stressConfig.spreadTicks * 0.5 + stressConfig.slippageTicks) * tickSize;
      const filledExit = openPosition.side === 'LONG' ? exitPrice - adversePerSidePts : exitPrice + adversePerSidePts;
      const pts =
        openPosition.side === 'LONG' ? filledExit - openPosition.entryPrice : openPosition.entryPrice - filledExit;
      const comm = stressConfig.commissionPerSide * qtyClosed * 2;
      const dollars = pts * qtyClosed * pointMultiplier - comm;
      const g = openPosition.greekAtEntry;
      const exitCtx = session
        ? computeBarTelemetrySnapshot(session.candles, replayIdx, currentGreekProfile, tickSize)
        : undefined;
      const tr: BacktestTrade = {
        id: `man_${Date.now()}_${manualTrades.length + 1}`,
        side: openPosition.side,
        qty: qtyClosed,
        entryTime: openPosition.entryTime,
        exitTime,
        entryPrice: Number(openPosition.entryPrice.toFixed(2)),
        exitPrice: Number(filledExit.toFixed(2)),
        pnlPoints: Number(pts.toFixed(2)),
        pnlDollars: Number(dollars.toFixed(2)),
        returnPct: Number(((dollars / Math.max(initialCapital, 1)) * 100).toFixed(2)),
        slTicks: openPosition.slTicks,
        tpTicks: openPosition.tpTicks,
        tickSize,
        reason,
        netGexAtEntry: g?.net_gex ?? null,
        netDexAtEntry: g?.net_dex ?? null,
        deltaAtEntry: g?.atm_delta ?? 0.5,
        maePoints: Number((finalMae ?? openPosition.maePoints).toFixed(2)),
        mfePoints: Number((finalMfe ?? openPosition.mfePoints).toFixed(2)),
        commissionPaid: Number(comm.toFixed(2)),
        slippagePoints: Number((adversePerSidePts * 2).toFixed(2)),
        setupTag: 'Untagged',
        note: '',
        entryContext: openPosition.entryContext,
        exitContext: exitCtx,
      };
      setManualTrades((prev) => [...prev, tr]);
      setManualMarkers((prev) => [...prev, { time: exitTime, price: filledExit, side: 'EXIT', label: reason, tradeId: tr.id }]);
      if (!keepRemainingOpen) {
        setOpenPosition(null);
      }
    },
    [openPosition, pointMultiplier, manualTrades.length, initialCapital, tickSize, stressConfig, session, replayIdx, currentGreekProfile],
  );

  const advanceReplayBar = useCallback(() => {
    if (!session || !session.candles.length) return;
    if (halfPhase === 1) {
      setHalfPhase(0);
      return;
    }
    if (replayIdx + 1 >= session.candles.length) {
      setIsPlaying(false);
      return;
    }
    setReplayIdx((prev) => Math.min(prev + 1, session.candles.length - 1));
    if (stepMode === 0.5) {
      setHalfPhase(1);
    } else {
      setHalfPhase(0);
    }
  }, [session, halfPhase, replayIdx, stepMode]);

  const stepBackReplayBar = useCallback(() => {
    setIsPlaying(false);
    if (stepMode === 0.5) {
      if (halfPhase === 0) {
        if (replayIdx > 0) setHalfPhase(1);
      } else {
        setHalfPhase(0);
        setReplayIdx((i) => Math.max(0, i - 1));
      }
    } else {
      setHalfPhase(0);
      setReplayIdx((i) => Math.max(0, i - 1));
    }
  }, [stepMode, halfPhase, replayIdx]);

  useEffect(() => {
    if (!isPlaying || !session) return;
    const ms = playSpeed === 20 ? 75 : playSpeed === 5 ? 240 : 700;
    const id = setInterval(() => {
      advanceReplayBar();
    }, ms);
    return () => clearInterval(id);
  }, [isPlaying, playSpeed, session, advanceReplayBar]);

  const defaultOffsets = useMemo(() => {
    const refPx = currentReplayBar?.c || 1000;
    const recentBars = replayCandles.slice(-14);
    const avgBarRange = recentBars.length
      ? recentBars.reduce((s, b) => s + Math.max(b.h - b.l, tickSize * 4), 0) / recentBars.length
      : refPx * 0.0025;
    const slDist = Math.max(tickSize * 8, avgBarRange * 1.4, refPx * 0.0025);
    const tpDist = Math.max(tickSize * 16, slDist * 2.0);
    return { slDist, tpDist };
  }, [currentReplayBar?.c, replayCandles, tickSize]);

  // Monitor Pending Limit / Stop Bracket Orders for auto-fill on replay candle touch
  useEffect(() => {
    if (!session || !currentReplayBar || openPosition || pendingOrders.length === 0) return;
    const bar = currentReplayBar;
    const matched = pendingOrders.find((po) => {
      if (bar.t <= po.createdBarT) return false;
      if (po.orderType === 'LIMIT') {
        return po.side === 'LONG' ? bar.l <= po.price : bar.h >= po.price;
      }
      return po.side === 'LONG' ? bar.h >= po.price : bar.l <= po.price;
    });
    if (!matched) return;

    const px = snapPrice(matched.price);
    const slPrice = snapPrice(matched.side === 'LONG' ? px - defaultOffsets.slDist : px + defaultOffsets.slDist);
    const tpPrice = snapPrice(matched.side === 'LONG' ? px + defaultOffsets.tpDist : px - defaultOffsets.tpDist);
    const initialTps: MultiTpLevel[] =
      matched.qty >= 2
        ? [
            {
              id: 'tp1',
              price: snapPrice(matched.side === 'LONG' ? px + defaultOffsets.tpDist * 0.5 : px - defaultOffsets.tpDist * 0.5),
              closePct: 50,
              hit: false,
              label: 'TP1 (50%)',
            },
            {
              id: 'tp2',
              price: tpPrice,
              closePct: 100,
              hit: false,
              label: 'TP2 (100%)',
            },
          ]
        : [{ id: 'tp1', price: tpPrice, closePct: 100, hit: false, label: 'TP' }];
    const entryCtx = computeBarTelemetrySnapshot(session.candles, replayIdx, currentGreekProfile, tickSize);

    setOpenPosition({
      side: matched.side,
      qty: matched.qty,
      initialQty: matched.qty,
      entryTime: bar.t,
      entryPrice: px,
      enteredInHalfPhase: halfPhase === 1,
      slPrice,
      tpLevels: initialTps,
      beMoved: false,
      slTicks: Number((Math.abs(px - slPrice) / tickSize).toFixed(1)),
      tpTicks: Number((Math.abs(tpPrice - px) / tickSize).toFixed(1)),
      maePoints: 0,
      mfePoints: 0,
      greekAtEntry: currentGreekProfile,
      entryContext: entryCtx,
    });
    setManualMarkers((prev) => [
      ...prev,
      {
        time: bar.t,
        price: px,
        side: matched.side === 'LONG' ? 'BUY' : 'SELL',
        label: `${matched.side === 'LONG' ? 'B' : 'S'} ${matched.orderType} ${matched.qty}`,
      },
    ]);
    setPendingOrders((prev) => prev.filter((o) => o.id !== matched.id));
  }, [
    replayIdx,
    halfPhase,
    session,
    currentReplayBar,
    openPosition,
    pendingOrders,
    snapPrice,
    defaultOffsets,
    currentGreekProfile,
    tickSize,
  ]);

  // Monitor Active Manual Position: evaluate SL & Multi-TPs strictly with NO automatic SL moving (#79)
  useEffect(() => {
    if (!session || !openPosition || !currentReplayBar) return;
    const canEvaluate =
      currentReplayBar.t > openPosition.entryTime ||
      (currentReplayBar.t === openPosition.entryTime && Boolean(openPosition.enteredInHalfPhase) && halfPhase === 0);
    if (!canEvaluate) return;

    const bar = currentReplayBar;
    const preSl = openPosition.slPrice;
    const unhitTps = openPosition.tpLevels
      .filter((t) => !t.hit && Number.isFinite(t.price) && t.price > 0)
      .sort((a, b) =>
        openPosition.side === 'LONG' ? a.price - b.price : b.price - a.price,
      );
    const nearestTp = unhitTps[0] ?? null;
    const slReason: BacktestTrade['reason'] = openPosition.beMoved ? 'BE' : 'SL';

    const slHit =
      preSl !== null &&
      preSl > 0 &&
      (openPosition.side === 'LONG' ? bar.l <= preSl : bar.h >= preSl);
    const tpHit =
      nearestTp !== null &&
      (openPosition.side === 'LONG' ? bar.h >= nearestTp.price : bar.l <= nearestTp.price);

    const resolveSlFirst = (): boolean => {
      if (!slHit) return false;
      if (!tpHit) return true;
      if (fillAssumption === 'conservative') return true;
      if (fillAssumption === 'optimistic') return false;
      const bullishBar = bar.c >= bar.o;
      return openPosition.side === 'LONG' ? bullishBar : !bullishBar;
    };

    const barFav =
      openPosition.side === 'LONG'
        ? Math.max(0, bar.h - openPosition.entryPrice)
        : Math.max(0, openPosition.entryPrice - bar.l);
    const barAdv =
      openPosition.side === 'LONG'
        ? Math.max(0, openPosition.entryPrice - bar.l)
        : Math.max(0, bar.h - openPosition.entryPrice);
    const nextMae = Number.isFinite(barAdv) ? Math.max(openPosition.maePoints, barAdv) : openPosition.maePoints;
    const nextMfe = Number.isFinite(barFav) ? Math.max(openPosition.mfePoints, barFav) : openPosition.mfePoints;

    if (resolveSlFirst() && preSl !== null) {
      const slDist = Math.abs(openPosition.entryPrice - preSl);
      closeManualPosition(preSl, bar.t, slReason, Math.max(nextMae, slDist), nextMfe);
      return;
    }

    if (tpHit && nearestTp) {
      const tpDist = Math.abs(nearestTp.price - openPosition.entryPrice);
      const isLastTp = unhitTps.length <= 1 || nearestTp.closePct >= 100 || openPosition.qty <= 1;
      const closeQty = isLastTp
        ? openPosition.qty
        : Math.max(1, Math.min(openPosition.qty, Math.round(openPosition.qty * (nearestTp.closePct / 100))));
      const remQty = openPosition.qty - closeQty;
      const reasonCode: BacktestTrade['reason'] =
        remQty <= 0 ? (unhitTps.length < openPosition.tpLevels.length ? 'TP2' : 'TP') : 'TP1';

      if (remQty <= 0) {
        closeManualPosition(nearestTp.price, bar.t, reasonCode, nextMae, Math.max(nextMfe, tpDist));
      } else {
        closeManualPosition(nearestTp.price, bar.t, reasonCode, nextMae, Math.max(nextMfe, tpDist), closeQty, true);
        setOpenPosition((prev) =>
          prev
            ? {
                ...prev,
                qty: remQty,
                tpLevels: prev.tpLevels.map((lvl) => (lvl.id === nearestTp.id ? { ...lvl, hit: true } : lvl)),
                maePoints: nextMae,
                mfePoints: Math.max(nextMfe, tpDist),
              }
            : null,
        );
      }
      return;
    }

    if (slHit && preSl !== null) {
      const slDist = Math.abs(openPosition.entryPrice - preSl);
      closeManualPosition(preSl, bar.t, slReason, Math.max(nextMae, slDist), nextMfe);
      return;
    }

    if (
      (Number.isFinite(nextMae) && nextMae !== openPosition.maePoints) ||
      (Number.isFinite(nextMfe) && nextMfe !== openPosition.mfePoints)
    ) {
      setOpenPosition((prev) => (prev ? { ...prev, maePoints: nextMae, mfePoints: nextMfe } : null));
    }
  }, [replayIdx, halfPhase, session, currentReplayBar, openPosition, closeManualPosition, fillAssumption]);

  // Split MTF aggregated candles + Historical GEX/DEX Replay Overlay
  const manualSplitCandles = useMemo(
    () => (manualSplitView ? aggregateCandlesForSplit(replayCandles, manualSplitTf) : []),
    [manualSplitView, replayCandles, manualSplitTf],
  );

  const histOverlay = useMemo(
    () => buildHistoricalGexOverlay(currentGreekProfile),
    [currentGreekProfile],
  );

  const manualStats = useMemo(() => {
    const realized = manualTrades.reduce((s, t) => s + t.pnlDollars, 0);
    let unrealized = 0;
    if (openPosition && currentReplayBar) {
      const pts =
        openPosition.side === 'LONG'
          ? currentReplayBar.c - openPosition.entryPrice
          : openPosition.entryPrice - currentReplayBar.c;
      unrealized = pts * openPosition.qty * pointMultiplier;
    }
    return {
      realized,
      unrealized,
      equity: initialCapital + realized + unrealized,
    };
  }, [manualTrades, openPosition, currentReplayBar, pointMultiplier, initialCapital]);

  const handleManualOrder = (side: 'LONG' | 'SHORT') => {
    if (!currentReplayBar || !session) return;
    if (openPosition) {
      if (openPosition.side === side) return;
      closeManualPosition(currentReplayBar.c, currentReplayBar.t, 'MANUAL');
    }
    const adversePerSidePts = (stressConfig.spreadTicks * 0.5 + stressConfig.slippageTicks) * tickSize;
    const px = snapPrice(side === 'LONG' ? currentReplayBar.c + adversePerSidePts : currentReplayBar.c - adversePerSidePts);
    const slPrice = snapPrice(side === 'LONG' ? px - defaultOffsets.slDist : px + defaultOffsets.slDist);
    const tpPrice = snapPrice(side === 'LONG' ? px + defaultOffsets.tpDist : px - defaultOffsets.tpDist);
    const initialTps: MultiTpLevel[] =
      orderQty >= 2
        ? [
            {
              id: 'tp1',
              price: snapPrice(side === 'LONG' ? px + defaultOffsets.tpDist * 0.5 : px - defaultOffsets.tpDist * 0.5),
              closePct: 50,
              hit: false,
              label: 'TP1 (50%)',
            },
            {
              id: 'tp2',
              price: tpPrice,
              closePct: 100,
              hit: false,
              label: 'TP2 (100%)',
            },
          ]
        : [{ id: 'tp1', price: tpPrice, closePct: 100, hit: false, label: 'TP' }];
    const slTicks = Number((Math.abs(px - slPrice) / tickSize).toFixed(1));
    const tpTicks = Number((Math.abs(tpPrice - px) / tickSize).toFixed(1));
    const entryCtx = computeBarTelemetrySnapshot(session.candles, replayIdx, currentGreekProfile, tickSize);
    setOpenPosition({
      side,
      qty: orderQty,
      initialQty: orderQty,
      entryTime: currentReplayBar.t,
      entryPrice: px,
      enteredInHalfPhase: halfPhase === 1,
      slPrice,
      tpLevels: initialTps,
      beMoved: false,
      slTicks,
      tpTicks,
      maePoints: 0,
      mfePoints: 0,
      greekAtEntry: currentGreekProfile,
      entryContext: entryCtx,
    });
    setManualMarkers((prev) => [
      ...prev,
      {
        time: currentReplayBar.t,
        price: px,
        side: side === 'LONG' ? 'BUY' : 'SELL',
        label: `${side === 'LONG' ? 'B' : 'S'} ${orderQty}`,
      },
    ]);
  };

  const handleManualPartialClose = (pct: number) => {
    if (!openPosition || !currentReplayBar) return;
    const closeQty = Math.max(1, Math.min(openPosition.qty, Math.round(openPosition.qty * pct)));
    const remQty = openPosition.qty - closeQty;
    if (remQty <= 0) {
      closeManualPosition(currentReplayBar.c, currentReplayBar.t, 'MANUAL');
    } else {
      closeManualPosition(currentReplayBar.c, currentReplayBar.t, 'MANUAL', undefined, undefined, closeQty, true);
      setOpenPosition((prev) => (prev ? { ...prev, qty: remQty } : null));
    }
  };

  const placePendingBracketOrder = useCallback(
    (priceVal: number) => {
      if (!currentReplayBar || !Number.isFinite(priceVal) || priceVal <= 0) return;
      const snapped = snapPrice(priceVal);
      setPendingOrders((prev) => [
        ...prev,
        {
          id: `po_${Date.now()}_${prev.length + 1}`,
          side: pendingOrderSide,
          orderType: pendingOrderType,
          price: snapped,
          qty: orderQty,
          createdBarT: currentReplayBar.t,
        },
      ]);
      setPendingClickMode(false);
    },
    [currentReplayBar, snapPrice, pendingOrderSide, pendingOrderType, orderQty],
  );

  const handleManualPriceLineChange = useCallback(
    (line: ChartPriceLine, newPrice: number) => {
      const snapped = snapPrice(newPrice);
      if (line.id?.startsWith('po_')) {
        setPendingOrders((prev) => prev.map((po) => (po.id === line.id ? { ...po, price: snapped } : po)));
        return;
      }
      setOpenPosition((prev) => {
        if (!prev) return prev;
        if (line.id?.startsWith('bt_tp_')) {
          const tpId = line.id.slice(6);
          const nextLevels = prev.tpLevels.map((lvl) => (lvl.id === tpId ? { ...lvl, price: snapped } : lvl));
          const furthest = nextLevels.filter((t) => !t.hit).slice(-1)[0];
          return {
            ...prev,
            tpLevels: nextLevels,
            tpTicks: furthest ? Number((Math.abs(furthest.price - prev.entryPrice) / tickSize).toFixed(1)) : prev.tpTicks,
          };
        }
        if (line.kind === 'SL' || line.id === 'bt_sl_line') {
          return {
            ...prev,
            slPrice: snapped,
            slTicks: Number((Math.abs(prev.entryPrice - snapped) / tickSize).toFixed(1)),
          };
        }
        return prev;
      });
    },
    [snapPrice, tickSize],
  );

  const manualPriceLines = useMemo<ChartPriceLine[]>(() => {
    const lines: ChartPriceLine[] = [];
    for (const po of pendingOrders) {
      lines.push({
        id: po.id,
        price: po.price,
        label: `${po.side} ${po.orderType} ${po.qty}`,
        subtitle: 'Pending · Drag to adjust',
        color: po.orderType === 'LIMIT' ? '#a78bfa' : '#f59e0b',
        dashed: true,
        draggable: true,
        kind: po.orderType,
      });
    }
    if (!openPosition) return lines;
    lines.push({
      id: 'bt_entry_line',
      price: openPosition.entryPrice,
      label: `${openPosition.side} ${openPosition.qty}`,
      subtitle: fmtSignedDollars(manualStats.unrealized),
      color: '#38bdf8',
      dashed: false,
      draggable: false,
      kind: 'ENTRY',
    });
    const slPts = openPosition.slPrice !== null ? Math.abs(openPosition.entryPrice - openPosition.slPrice) : 0;
    const activeTps = openPosition.tpLevels.filter((t) => !t.hit);
    activeTps.forEach((lvl, idx) => {
      const tpPts = Math.abs(lvl.price - openPosition.entryPrice);
      const tpDollars = tpPts * openPosition.qty * (lvl.closePct / 100) * pointMultiplier;
      const rrTxt = slPts > 1e-6 ? ` · ${(tpPts / slPts).toFixed(2)}R` : '';
      const isFinal = idx === activeTps.length - 1;
      lines.push({
        id: `bt_tp_${lvl.id}`,
        price: lvl.price,
        label: activeTps.length > 1 ? `TP${idx + 1} (${lvl.closePct}%)` : 'TP',
        subtitle: `+$${Math.round(tpDollars).toLocaleString()}${rrTxt}`,
        color: isFinal ? '#10b981' : '#22d3ee',
        dashed: !isFinal,
        draggable: true,
        kind: 'TP',
      });
    });
    if (openPosition.slPrice !== null && Number.isFinite(openPosition.slPrice)) {
      const slDollars = slPts * openPosition.qty * pointMultiplier;
      lines.push({
        id: 'bt_sl_line',
        price: openPosition.slPrice,
        label: openPosition.beMoved ? 'SL (BE)' : 'SL',
        subtitle: `-$${Math.round(slDollars).toLocaleString()}`,
        color: '#f43f5e',
        dashed: false,
        draggable: true,
        kind: 'SL',
      });
    }
    return lines;
  }, [pendingOrders, openPosition, manualStats.unrealized, pointMultiplier]);

  const manualPositionZones = useMemo<ChartPositionZone[]>(() => {
    if (!openPosition) return [];
    const activeTps = openPosition.tpLevels.filter((t) => !t.hit);
    return [
      {
        id: 'bt_active_zone',
        side: openPosition.side,
        entryPrice: openPosition.entryPrice,
        entryTime: openPosition.entryTime,
        tpPrice: activeTps[activeTps.length - 1]?.price ?? null,
        tp1Price: activeTps.length > 1 ? activeTps[0].price : null,
        slPrice: openPosition.slPrice,
        qty: openPosition.qty,
        pointMultiplier,
        unrealizedDollars: manualStats.unrealized,
      },
    ];
  }, [openPosition, pointMultiplier, manualStats.unrealized]);

  const handleSaveManualRunToResults = () => {
    if (!session || manualTrades.length === 0) return;
    const run = summarizeRunFromTrades({
      id: `manual_${Date.now()}`,
      name: `Manual · ${symbol} ${timeframe} (${startDate} → ${endDate})`,
      mode: 'manual',
      symbol,
      timeframe,
      startDate,
      endDate,
      initialCapital,
      trades: manualTrades,
      stressConfig,
    });
    setRuns((prev) => [run, ...prev]);
    setActiveRunId(run.id);
    setSubTab('results');
    onSaveRunToCloud?.(run);
  };

  const handleEndAndSaveManualSession = () => {
    if (!session) return;
    setIsPlaying(false);
    let finalTrades = [...manualTrades];
    if (openPosition && currentReplayBar) {
      const qtyClosed = openPosition.qty;
      const adversePerSidePts = (stressConfig.spreadTicks * 0.5 + stressConfig.slippageTicks) * tickSize;
      const filledExit =
        openPosition.side === 'LONG' ? currentReplayBar.c - adversePerSidePts : currentReplayBar.c + adversePerSidePts;
      const pts =
        openPosition.side === 'LONG' ? filledExit - openPosition.entryPrice : openPosition.entryPrice - filledExit;
      const comm = stressConfig.commissionPerSide * qtyClosed * 2;
      const dollars = pts * qtyClosed * pointMultiplier - comm;
      const g = openPosition.greekAtEntry;
      const exitCtx = computeBarTelemetrySnapshot(session.candles, replayIdx, currentGreekProfile, tickSize);
      const closedTrade: BacktestTrade = {
        id: `man_${Date.now()}_${finalTrades.length + 1}`,
        side: openPosition.side,
        qty: qtyClosed,
        entryTime: openPosition.entryTime,
        exitTime: currentReplayBar.t,
        entryPrice: Number(openPosition.entryPrice.toFixed(2)),
        exitPrice: Number(filledExit.toFixed(2)),
        pnlPoints: Number(pts.toFixed(2)),
        pnlDollars: Number(dollars.toFixed(2)),
        returnPct: Number(((dollars / Math.max(initialCapital, 1)) * 100).toFixed(2)),
        slTicks: openPosition.slTicks,
        tpTicks: openPosition.tpTicks,
        tickSize,
        reason: 'EOD',
        netGexAtEntry: g?.net_gex ?? null,
        netDexAtEntry: g?.net_dex ?? null,
        deltaAtEntry: g?.atm_delta ?? 0.5,
        maePoints: Number(openPosition.maePoints.toFixed(2)),
        mfePoints: Number(openPosition.mfePoints.toFixed(2)),
        commissionPaid: Number(comm.toFixed(2)),
        slippagePoints: Number((adversePerSidePts * 2).toFixed(2)),
        setupTag: 'Session End',
        note: 'Closed automatically on End & Save Session',
        entryContext: openPosition.entryContext,
        exitContext: exitCtx,
      };
      finalTrades = [...finalTrades, closedTrade];
      setManualTrades(finalTrades);
      setManualMarkers((prev) => [
        ...prev,
        { time: currentReplayBar.t, price: filledExit, side: 'EXIT', label: 'SESSION END', tradeId: closedTrade.id },
      ]);
      setOpenPosition(null);
    }
    const run = summarizeRunFromTrades({
      id: `manual_${Date.now()}`,
      name: `Manual · ${symbol} ${timeframe} (${startDate} → ${endDate})`,
      mode: 'manual',
      symbol,
      timeframe,
      startDate,
      endDate,
      initialCapital,
      trades: finalTrades,
      stressConfig,
    });
    setRuns((prev) => [run, ...prev]);
    setActiveRunId(run.id);
    setSubTab('results');
    onSaveRunToCloud?.(run);
  };

  // ==================== SMART MULTI-TURN AI STRATEGY CREATOR ====================
  const sendAiMessage = async (textOverride?: string) => {
    const text = (textOverride ?? aiInput).trim();
    if (!text || aiGenerating) return;
    const userMsg: AiChatMessage = {
      id: `u_${Date.now()}`,
      role: 'user',
      content: text,
    };
    const nextHistory = [...aiMessages, userMsg];
    setAiMessages(nextHistory);
    if (!textOverride) setAiInput('');
    setAiGenerating(true);
    setAiError('');

    try {
      const res = await fetch('/api/ai/pinescript', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: nextHistory.map((m) => ({ role: m.role, content: m.content })),
          symbol,
          timeframe,
          provider: getPreferredAiProvider(),
        }),
      });
      const data: AiPineResponse & { error?: string; needsAiKey?: boolean } = await res.json();
      if (!res.ok) {
        if (data.needsAiKey || res.status === 503) setAiNeedsKeyAlert(true);
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      setAiNeedsKeyAlert(false);

      const assistantMsg: AiChatMessage = {
        id: `a_${Date.now()}`,
        role: 'assistant',
        content: data.assistantMessage || data.summary || 'Parameters reviewed.',
        missingQuestions: data.status === 'needs_info' ? data.missingQuestions : undefined,
        quickSuggestions: data.status === 'needs_info' ? data.quickSuggestions : undefined,
      };
      setAiMessages((prev) => [...prev, assistantMsg]);

      if (data.status === 'ready' && data.pineCode?.trim()) {
        setAiDraft(data);
      }
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'AI Strategy Architect request failed');
    } finally {
      setAiGenerating(false);
    }
  };

  const resetAiConversation = () => {
    setAiMessages([]);
    setAiDraft(null);
    setAiError('');
    setAiInput('');
  };

  // ==================== PURE PINESCRIPT CODE AUTO BACKTEST ====================
  const handleRunAutoBacktest = async (codeOverride?: string, nameOverride?: string) => {
    const codeToRun = (codeOverride ?? pineCode).trim();
    setAutoError('');
    if (!codeToRun) {
      setAutoError('Paste PineScript v5 strategy code first, or create one using the AI PineScript Creator.');
      return;
    }

    const parsedCheck = extractRulesFromPineCode(codeToRun);
    if (!parsedCheck.isValid) {
      setAutoError(parsedCheck.warnings[0] || 'Could not detect entry rules in your PineScript code.');
      return;
    }

    let activeSession = session;
    if (
      !activeSession ||
      activeSession.symbol !== symbol ||
      activeSession.timeframe !== timeframe ||
      activeSession.start_date !== startDate ||
      activeSession.end_date !== endDate
    ) {
      activeSession = await loadBacktestSession(startDate, endDate);
    }
    if (!activeSession || !activeSession.candles.length) return;

    const trailNum = overrideTrailTicks.trim() ? Math.max(0, Number(overrideTrailTicks) || 0) : null;
    const beNum = overrideBeTicks.trim() ? Math.max(0, Number(overrideBeTicks) || 0) : null;
    const cdNum = overrideCooldownBars.trim() ? Math.max(0, Number(overrideCooldownBars) || 0) : null;
    const maxDayNum = overrideMaxPerDay.trim() ? Math.max(0, Number(overrideMaxPerDay) || 0) : null;

    const { result, markers, debugBars } = runPineScriptAutoBacktest({
      runName: nameOverride ?? pineName,
      symbol,
      timeframe,
      startDate: activeSession.start_date,
      endDate: activeSession.end_date,
      candles: activeSession.candles,
      greeksTimeline: activeSession.greeks_timeline,
      intradayGexFrames: activeSession.intraday_gex_frames,
      pineCode: codeToRun,
      qty: orderQty,
      pointMultiplier: activeSession.point_multiplier,
      initialCapital,
      htfTimeframe,
      stressConfig,
      fillAssumption,
      trailingStopTicksOverride: trailNum,
      breakevenTriggerTicksOverride: beNum,
      exitEodOverride: overrideExitEod ? true : null,
      cooldownBarsOverride: cdNum,
      maxTradesPerDayOverride: maxDayNum,
    });
    setAutoMarkers(markers);
    setAutoDebugBars(debugBars);
    setInspectedBarDebug(debugBars[debugBars.length - 1] ?? null);
    setPortfolioBreakdown([]);
    setInspectedAutoTradeId(null);
    setRuns((prev) => [result, ...prev]);
    setActiveRunId(result.id);
    setSensitivityGrid(null);
    setStressCurve(null);
    onSaveRunToCloud?.(result);
  };

  // Multi-Symbol Portfolio Backtest (#81)
  const handleRunPortfolioBacktest = async () => {
    const codeToRun = pineCode.trim();
    setAutoError('');
    if (!codeToRun) {
      setAutoError('Paste PineScript v5 strategy code before running Portfolio Backtest.');
      return;
    }
    const syms = portfolioSymbols.length >= 2 ? portfolioSymbols : [symbol, 'ES'].filter((v, i, a) => a.indexOf(v) === i);
    const parsedCheck = extractRulesFromPineCode(codeToRun);
    if (!parsedCheck.isValid) {
      setAutoError(parsedCheck.warnings[0] || 'Could not detect entry rules in your PineScript code.');
      return;
    }
    setPortfolioRunning(true);
    try {
      const trailNum = overrideTrailTicks.trim() ? Math.max(0, Number(overrideTrailTicks) || 0) : null;
      const beNum = overrideBeTicks.trim() ? Math.max(0, Number(overrideBeTicks) || 0) : null;
      const cdNum = overrideCooldownBars.trim() ? Math.max(0, Number(overrideCooldownBars) || 0) : null;
      const maxDayNum = overrideMaxPerDay.trim() ? Math.max(0, Number(overrideMaxPerDay) || 0) : null;

      const responses = await Promise.all(
        syms.map(async (sym) => {
          const url = `/api/backtest/session?symbol=${encodeURIComponent(sym)}&start=${encodeURIComponent(startDate)}&end=${encodeURIComponent(endDate)}&timeframe=${encodeURIComponent(timeframe)}&bucket=${bucketStep}`;
          const res = await fetch(url);
          const data = await res.json();
          if (!res.ok) throw new Error(`${sym}: ${data.error || res.status}`);
          return { sym, sess: data as BacktestSessionResponse };
        }),
      );

      const perSymStats: Array<{ symbol: string; trades: number; winRatePct: number; profitFactor: number; netPnl: number }> = [];
      const combinedTrades: BacktestTrade[] = [];
      for (const { sym, sess } of responses) {
        if (!sess.candles.length) continue;
        const { result } = runPineScriptAutoBacktest({
          symbol: sym,
          timeframe,
          startDate: sess.start_date,
          endDate: sess.end_date,
          candles: sess.candles,
          greeksTimeline: sess.greeks_timeline,
          intradayGexFrames: sess.intraday_gex_frames,
          pineCode: codeToRun,
          qty: orderQty,
          pointMultiplier: sess.point_multiplier,
          initialCapital,
          htfTimeframe,
          stressConfig,
          fillAssumption,
          trailingStopTicksOverride: trailNum,
          breakevenTriggerTicksOverride: beNum,
          exitEodOverride: overrideExitEod ? true : null,
          cooldownBarsOverride: cdNum,
          maxTradesPerDayOverride: maxDayNum,
        });
        perSymStats.push({
          symbol: sym,
          trades: result.totalTrades,
          winRatePct: result.winRatePct,
          profitFactor: result.profitFactor,
          netPnl: result.netPnl,
        });
        for (const t of result.trades) {
          combinedTrades.push({
            ...t,
            id: `${sym}_${t.id}`,
            setupTag: t.setupTag && t.setupTag !== 'Untagged' ? `${sym}:${t.setupTag}` : sym,
          });
        }
      }

      if (!combinedTrades.length) {
        setAutoError(`Portfolio backtest across ${syms.join('+')} produced 0 trades.`);
        return;
      }

      const portfolioRun = summarizeRunFromTrades({
        id: `port_${Date.now()}`,
        name: `${pineName.trim() || parsedCheck.strategyTitle} [Portfolio ${syms.join('+')}]`,
        mode: 'auto_pinescript',
        symbol: syms.join('+'),
        timeframe,
        startDate,
        endDate,
        initialCapital,
        trades: combinedTrades,
        pineCode: codeToRun,
        htfTimeframe,
        stressConfig,
      });
      setPortfolioBreakdown(perSymStats);
      setRuns((prev) => [portfolioRun, ...prev]);
      setActiveRunId(portfolioRun.id);
      setStressCurve(null);
      onSaveRunToCloud?.(portfolioRun);
    } catch (err) {
      setAutoError(err instanceof Error ? err.message : 'Portfolio backtest failed');
    } finally {
      setPortfolioRunning(false);
    }
  };

  // Save PineScript Version Snapshot (#86) & Inject No-Code Rule Blocks (#87)
  const handleSavePineVersion = () => {
    if (!pineCode.trim()) return;
    const snap: PineVersionSnapshot = {
      id: `pv_${Date.now()}`,
      label: pineName.trim() || parsedPinePreview.strategyTitle || `Version ${pineVersions.length + 1}`,
      createdAt: Date.now(),
      code: pineCode,
    };
    setPineVersions((prev) => [snap, ...prev].slice(0, 25));
    setVersionsOpen(true);
  };

  const injectRuleBlockIntoPine = (clause: string) => {
    const trimmed = pineCode.trim();
    const targetKey = ruleBuilderSide === 'LONG' ? 'longCond' : 'shortCond';
    if (!trimmed) {
      const starter = `//@version=5\nstrategy("GEX & Orderflow Strategy", overlay=true, default_qty_value=1)\nstopLossTicks = input.int(20, "SL Ticks")\ntakeProfitTicks = input.int(40, "TP Ticks")\n\nlongCond = ${ruleBuilderSide === 'LONG' ? clause : 'close > vwap and bar_delta > 0'}\nshortCond = ${ruleBuilderSide === 'SHORT' ? clause : 'close < vwap and bar_delta < 0'}\n\nif (longCond)\n    strategy.entry("L", strategy.long)\nif (shortCond)\n    strategy.entry("S", strategy.short)\n`;
      setPineCode(starter);
      return;
    }
    const lineRe = new RegExp(`^(${targetKey}\\s*:?=\\s*)(.+)$`, 'im');
    if (lineRe.test(pineCode)) {
      setPineCode((prev) =>
        prev.replace(lineRe, (_m, prefix, rhs) =>
          rhs.toLowerCase().includes(clause.toLowerCase()) ? `${prefix}${rhs}` : `${prefix}${rhs.trim()} and ${clause}`,
        ),
      );
    } else {
      setPineCode((prev) => `${prev.trimEnd()}\n${targetKey} = ${clause}\n`);
    }
  };

  const syncExitOverridesIntoPine = () => {
    let code = pineCode || '';
    const upsertLine = (src: string, keyPattern: RegExp, line: string): string => {
      if (keyPattern.test(src)) return src.replace(keyPattern, line);
      const entryIdx = src.search(/\bif\s*\(|\bstrategy\.entry/i);
      if (entryIdx > 0) return `${src.slice(0, entryIdx)}${line}\n${src.slice(entryIdx)}`;
      return `${src.trimEnd()}\n${line}\n`;
    };
    const tVal = Math.max(0, Number(overrideTrailTicks) || 0);
    const bVal = Math.max(0, Number(overrideBeTicks) || 0);
    const cVal = Math.max(0, Number(overrideCooldownBars) || 0);
    const mVal = Math.max(0, Number(overrideMaxPerDay) || 0);
    if (tVal > 0) code = upsertLine(code, /(?:trailingStopTicks|trailTicks)[^\r\n]*/i, `trailingStopTicks = input.int(${tVal}, "Trail Ticks")`);
    if (bVal > 0) code = upsertLine(code, /(?:breakevenTriggerTicks|beTriggerTicks|beTicks)[^\r\n]*/i, `breakevenTriggerTicks = input.int(${bVal}, "BE Trigger Ticks")`);
    if (overrideExitEod) code = upsertLine(code, /(?:exitEod|closeAtEod)[^\r\n]*/i, `exitEod = input.bool(true, "Flatten at EOD")`);
    if (cVal > 0) code = upsertLine(code, /(?:cooldownBars|cooldown_bars)[^\r\n]*/i, `cooldownBars = input.int(${cVal}, "Cooldown Bars")`);
    if (mVal > 0) code = upsertLine(code, /(?:maxTradesPerDay|max_trades_per_day)[^\r\n]*/i, `maxTradesPerDay = input.int(${mVal}, "Max Trades/Day")`);
    setPineCode(code);
  };

  const handleRunOptimizer = async () => {
    if (!pineCode.trim()) {
      setAutoError('Paste or generate PineScript v5 code before running the grid optimizer.');
      return;
    }
    let activeSession = session;
    if (
      !activeSession ||
      activeSession.symbol !== symbol ||
      activeSession.timeframe !== timeframe ||
      activeSession.start_date !== startDate ||
      activeSession.end_date !== endDate
    ) {
      activeSession = await loadBacktestSession(startDate, endDate);
    }
    if (!activeSession || !activeSession.candles.length) return;

    const cdNum = overrideCooldownBars.trim() ? Math.max(0, Number(overrideCooldownBars) || 0) : null;
    const maxDayNum = overrideMaxPerDay.trim() ? Math.max(0, Number(overrideMaxPerDay) || 0) : null;

    const cands = runStrategyGridOptimizer({
      symbol,
      timeframe,
      startDate: activeSession.start_date,
      endDate: activeSession.end_date,
      candles: activeSession.candles,
      greeksTimeline: activeSession.greeks_timeline,
      pineCode,
      qty: orderQty,
      pointMultiplier: activeSession.point_multiplier,
      initialCapital,
      htfTimeframe,
      stressConfig,
      fillAssumption,
      exitEodOverride: overrideExitEod ? true : null,
      cooldownBarsOverride: cdNum,
      maxTradesPerDayOverride: maxDayNum,
    });
    setOptimizerResults(cands);
    setOptimizerOpen(true);
  };

  const applyOptimizerCandidate = (cand: OptimizerCandidate) => {
    let updated = pineCode;
    const replaceOrInsert = (src: string, pat: RegExp, line: string) =>
      pat.test(src) ? src.replace(pat, line) : `${line}\n${src}`;
    updated = replaceOrInsert(
      updated,
      /(?:stopLossTicks|slTicks|sl_ticks)[^\r\n]*/i,
      `stopLossTicks = input.int(${cand.slTicksUsed}, "SL Ticks")`,
    );
    updated = replaceOrInsert(
      updated,
      /(?:takeProfitTicks|tpTicks|tp_ticks)[^\r\n]*/i,
      `takeProfitTicks = input.int(${cand.tpTicksUsed}, "TP Ticks")`,
    );
    setPineCode(updated);
    setOverrideTrailTicks(cand.trailingStopTicks ? String(cand.trailingStopTicks) : '');
    setOverrideBeTicks(cand.breakevenTriggerTicks ? String(cand.breakevenTriggerTicks) : '');
    void handleRunAutoBacktest(updated, `${pineName || parsedPinePreview.strategyTitle} [Opt SL${cand.slTicksUsed}/TP${cand.tpTicksUsed}]`);
  };

  const activeRun = useMemo(
    () => runs.find((r) => r.id === activeRunId) || runs[0] || null,
    [runs, activeRunId],
  );

  // Per-session journal updater (strictly scoped to the selected BacktestRunResult, never combined across sessions)
  const updateTradeJournalInActiveRun = useCallback(
    (tradeId: string, patch: { setupTag?: string; note?: string }) => {
      if (!activeRun) return;
      const updatedRun: BacktestRunResult = {
        ...activeRun,
        trades: activeRun.trades.map((t) => (t.id === tradeId ? { ...t, ...patch } : t)),
      };
      setRuns((prev) => prev.map((run) => (run.id === activeRun.id ? updatedRun : run)));
      onSaveRunToCloud?.(updatedRun);
    },
    [activeRun, onSaveRunToCloud],
  );

  const deleteRunFromMemory = (runId: string) => {
    setRuns((prev) => {
      const next = prev.filter((r) => r.id !== runId);
      if (activeRunId === runId) {
        setActiveRunId(next[0]?.id || '');
      }
      return next;
    });
    setCompareRunIds((prev) => prev.filter((id) => id !== runId));
    onDeleteRunFromCloud?.(runId);
  };

  // Explicit User Request: AI Trade-by-Trade Summary ("What I did wrong / right")
  const handleAnalyzeTradesWithAi = async () => {
    if (!activeRun || !activeRun.trades.length || aiReviewLoading) return;
    setAiReviewLoading(true);
    setAiReviewError('');
    try {
      const res = await fetch('/api/ai/analyze-trades', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ run: activeRun, provider: getPreferredAiProvider() }),
      });
      const data: (AiRunReview & { error?: string; needsAiKey?: boolean }) | undefined = await res.json();
      if (!res.ok || !data) {
        if (data?.needsAiKey || res.status === 503) setAiNeedsKeyAlert(true);
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      setAiNeedsKeyAlert(false);
      const updatedRun: BacktestRunResult = { ...activeRun, aiReview: data };
      setRuns((prev) => prev.map((r) => (r.id === activeRun.id ? updatedRun : r)));
      onSaveRunToCloud?.(updatedRun);
      if (data.tradeReviews?.length) {
        setExpandedTradeReviewId(data.tradeReviews[0].tradeId);
      }
    } catch (err) {
      setAiReviewError(err instanceof Error ? err.message : 'AI Trade Analysis failed');
    } finally {
      setAiReviewLoading(false);
    }
  };

  // Part 4.2: Open Interactive Trade Replay Chart Modal for any completed trade
  const openTradeReplayModal = async (trade: BacktestTrade, run: BacktestRunResult) => {
    const coversTrade =
      session &&
      session.symbol === run.symbol &&
      session.timeframe === run.timeframe &&
      session.candles.some((c) => c.t >= trade.entryTime && c.t <= trade.exitTime);
    if (coversTrade && session) {
      setReplayModalState({
        trade,
        run,
        candles: session.candles,
        greeks: session.greeks_timeline,
        loading: false,
        error: '',
      });
      return;
    }
    setReplayModalState({
      trade,
      run,
      candles: [],
      greeks: [],
      loading: true,
      error: '',
    });
    try {
      const url = `/api/backtest/session?symbol=${encodeURIComponent(run.symbol)}&start=${encodeURIComponent(run.startDate)}&end=${encodeURIComponent(run.endDate)}&timeframe=${encodeURIComponent(run.timeframe)}&bucket=${bucketStep}`;
      const res = await fetch(url);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setReplayModalState({
        trade,
        run,
        candles: data.candles || [],
        greeks: data.greeks_timeline || [],
        loading: false,
        error: '',
      });
    } catch (err) {
      setReplayModalState((prev) =>
        prev ? { ...prev, loading: false, error: err instanceof Error ? err.message : 'Failed to load trade candles' } : null,
      );
    }
  };

  // Per-session journal attribution (strictly scoped to activeRun only)
  const activeRunJournalStats = useMemo(() => {
    if (!activeRun) return [];
    const byTag = new Map<string, BacktestTrade[]>();
    for (const t of activeRun.trades) {
      const tag = (t.setupTag || '').trim() || 'Untagged';
      const arr = byTag.get(tag) ?? [];
      arr.push(t);
      byTag.set(tag, arr);
    }
    return [...byTag.entries()]
      .map(([tag, list]) => {
        const wins = list.filter((t) => t.pnlDollars > 0).length;
        const net = list.reduce((s, t) => s + t.pnlDollars, 0);
        return {
          tag,
          trades: list.length,
          winRatePct: Number(((wins / Math.max(list.length, 1)) * 100).toFixed(1)),
          netPnl: Number(net.toFixed(2)),
        };
      })
      .sort((a, b) => b.netPnl - a.netPnl);
  }, [activeRun]);

  // Async 10,000-Trade Monte Carlo WebWorker (#85, #105)
  useEffect(() => {
    if (!activeRun || !activeRun.trades.length) {
      setMonteCarlo(null);
      return;
    }
    let cancelled = false;
    setMcComputing(true);
    const pnls = activeRun.trades.map((t) => t.pnlDollars);
    void runMonteCarloAsync(pnls, activeRun.initialCapital, mcIterations, mcRuinFloorPct)
      .then((res) => {
        if (!cancelled) setMonteCarlo(res);
      })
      .finally(() => {
        if (!cancelled) setMcComputing(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeRun, mcIterations, mcRuinFloorPct]);

  // Session-Segmented Performance Table (#83)
  const sessionSegmentedStats = useMemo(() => {
    if (!activeRun || !activeRun.trades.length) return [];
    const buckets: Array<{ id: string; label: string; range: string; trades: BacktestTrade[] }> = [
      { id: 'asia', label: 'Asia / Overnight', range: '18:00–02:59 ET', trades: [] },
      { id: 'london', label: 'London Session', range: '03:00–09:29 ET', trades: [] },
      { id: 'rth_am', label: 'NY RTH Morning', range: '09:30–11:59 ET', trades: [] },
      { id: 'ny_lunch', label: 'NY Lunch', range: '12:00–13:59 ET', trades: [] },
      { id: 'power_hr', label: 'NY Power Hour', range: '14:00–16:59 ET', trades: [] },
      { id: 'other', label: 'Settlement / Maint', range: '17:00–17:59 ET', trades: [] },
    ];
    for (const t of activeRun.trades) {
      const et = getEtParts(t.entryTime);
      const mins = et.hour * 60 + et.minute;
      if (mins >= 18 * 60 || mins < 3 * 60) buckets[0].trades.push(t);
      else if (mins >= 3 * 60 && mins < 9 * 60 + 30) buckets[1].trades.push(t);
      else if (mins >= 9 * 60 + 30 && mins < 12 * 60) buckets[2].trades.push(t);
      else if (mins >= 12 * 60 && mins < 14 * 60) buckets[3].trades.push(t);
      else if (mins >= 14 * 60 && mins < 17 * 60) buckets[4].trades.push(t);
      else buckets[5].trades.push(t);
    }
    return buckets
      .filter((b) => b.trades.length > 0)
      .map((b) => {
        const wins = b.trades.filter((t) => t.pnlDollars > 0);
        const losses = b.trades.filter((t) => t.pnlDollars < 0);
        const gw = wins.reduce((s, t) => s + t.pnlDollars, 0);
        const gl = losses.reduce((s, t) => s + Math.abs(t.pnlDollars), 0);
        const net = gw - gl;
        return {
          id: b.id,
          label: b.label,
          range: b.range,
          count: b.trades.length,
          winRatePct: Number(((wins.length / b.trades.length) * 100).toFixed(1)),
          profitFactor: gl > 0 ? Number((gw / gl).toFixed(2)) : gw > 0 ? 9.99 : 0,
          avgPnl: Number((net / b.trades.length).toFixed(2)),
          netPnl: Number(net.toFixed(2)),
        };
      });
  }, [activeRun]);

  // Slippage & Spread Stress Curve Trigger (#84)
  const handleRunStressCurve = useCallback(() => {
    if (!activeRun || !activeRun.trades.length) return;
    if (session && activeRun.pineCode && session.symbol === activeRun.symbol && session.candles.length > 0) {
      const rows = runSlippageStressCurve({
        symbol: activeRun.symbol,
        timeframe: activeRun.timeframe,
        startDate: session.start_date,
        endDate: session.end_date,
        candles: session.candles,
        greeksTimeline: session.greeks_timeline,
        pineCode: activeRun.pineCode,
        qty: orderQty,
        pointMultiplier: session.point_multiplier,
        initialCapital: activeRun.initialCapital,
        htfTimeframe: activeRun.htfTimeframe || 'none',
        spreadTicks: activeRun.stressConfig?.spreadTicks ?? spreadTicks,
        commissionPerSide: activeRun.stressConfig?.commissionPerSide ?? commissionPerSide,
        fillAssumption,
      });
      setStressCurve({ runId: activeRun.id, rows });
      return;
    }
    const baseSlip = activeRun.stressConfig?.slippageTicks ?? 0;
    const symTick = getTickSize(activeRun.symbol);
    const mult = activeRun.symbol.startsWith('NQ') ? 20 : activeRun.symbol.startsWith('ES') ? 50 : activeRun.symbol.startsWith('GC') ? 100 : 1;
    const rows: SlippageStressPoint[] = [0, 1, 2, 4, 8].map((slTicks) => {
      const deltaTicks = slTicks - baseSlip;
      const adjTrades = activeRun.trades.map((t) => {
        const extraCost = deltaTicks * 2 * (t.tickSize ?? symTick) * t.qty * mult;
        return { ...t, pnlDollars: Number((t.pnlDollars - extraCost).toFixed(2)) };
      });
      const summ = summarizeRunFromTrades({
        id: 'stress',
        name: 'Stress',
        mode: activeRun.mode,
        symbol: activeRun.symbol,
        timeframe: activeRun.timeframe,
        startDate: activeRun.startDate,
        endDate: activeRun.endDate,
        initialCapital: activeRun.initialCapital,
        trades: adjTrades,
      });
      return {
        slippageTicks: slTicks,
        netPnl: summ.netPnl,
        profitFactor: summ.profitFactor,
        expectancyDollars: summ.expectancyDollars,
        maxDrawdownPct: summ.maxDrawdownPct,
        winRatePct: summ.winRatePct,
        totalTrades: summ.totalTrades,
      };
    });
    setStressCurve({ runId: activeRun.id, rows });
  }, [activeRun, session, orderQty, spreadTicks, commissionPerSide, fillAssumption]);

  const walkForward = useMemo(() => {
    if (!activeRun || !activeRun.trades.length) return null;
    return analyzeWalkForwardAndGex(activeRun.trades, activeRun.initialCapital);
  }, [activeRun]);

  const autoOverlay = useMemo(() => {
    if (!session || !session.candles.length) return { greek: null as HistoricalGreekProfile | null, overlay: { gexLevels: [] as GexStrikeRow[], gexKeyLevels: [] as GexKeyLevel[] } };
    const latestBar = session.candles[session.candles.length - 1];
    const gk = resolveGreekProfileAtTimestamp(
      latestBar.T || latestBar.t,
      session.greeks_timeline,
      session.intraday_gex_frames,
    );
    return { greek: gk, overlay: buildHistoricalGexOverlay(gk) };
  }, [session]);

  const exportCsv = (run: BacktestRunResult) => {
    const header =
      'ID,Side,Qty,EntryUTC,ExitUTC,EntryPrice,ExitPrice,Points,SL_Ticks,TP_Ticks,MAE_Pts,MFE_Pts,Commission,Slippage_Pts,PnL_Dollars,Return_Pct,Reason,NetGEX,NetDEX,SetupTag,Note\n';
    const rows = run.trades
      .map((t) =>
        [
          t.id,
          t.side,
          t.qty,
          new Date(t.entryTime).toISOString(),
          new Date(t.exitTime).toISOString(),
          t.entryPrice,
          t.exitPrice,
          t.pnlPoints,
          t.slTicks ?? '',
          t.tpTicks ?? '',
          t.maePoints ?? '',
          t.mfePoints ?? '',
          t.commissionPaid ?? 0,
          t.slippagePoints ?? 0,
          t.pnlDollars,
          t.returnPct,
          t.reason,
          t.netGexAtEntry ?? '',
          t.netDexAtEntry ?? '',
          `"${(t.setupTag || '').replace(/"/g, '""')}"`,
          `"${(t.note || '').replace(/"/g, '""')}"`,
        ].join(','),
      )
      .join('\n');
    const blob = new Blob([header + rows], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `deepgex_backtest_${run.symbol}_${run.startDate}_${run.endDate}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // Part 4.4: Export Full Run JSON, Import JSON & Printable HTML Report
  const exportRunJson = (run: BacktestRunResult) => {
    const blob = new Blob([JSON.stringify(run, null, 2)], { type: 'application/json;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `deepgex_run_${run.symbol}_${run.startDate}_${run.endDate}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleImportRunJson = async (file: File) => {
    try {
      const txt = await file.text();
      const parsed = JSON.parse(txt);
      const list: BacktestRunResult[] = Array.isArray(parsed) ? parsed : [parsed];
      const valid = list.filter((r) => r && r.id && Array.isArray(r.trades) && typeof r.netPnl === 'number');
      if (!valid.length) return;
      const stamped = valid.map((r) => ({ ...r, id: `${r.id}_imp_${Date.now().toString().slice(-4)}` }));
      setRuns((prev) => [...stamped, ...prev]);
      setActiveRunId(stamped[0].id);
    } catch {
      // ignore invalid json
    }
  };

  const exportPrintableHtmlReport = (run: BacktestRunResult) => {
    const tzLabel = getTimezoneSuffix(timezone);
    const rowsHtml = run.trades
      .map(
        (t) =>
          `<tr><td>${t.side} x${t.qty}</td><td>${formatZoneStamp(t.entryTime, timezone)}</td><td>${formatZoneStamp(t.exitTime, timezone)}</td><td>${t.entryPrice.toFixed(2)}</td><td>${t.exitPrice.toFixed(2)}</td><td>${t.reason}</td><td style="color:${t.pnlDollars >= 0 ? '#059669' : '#e11d48'}">${fmtSignedDollars(t.pnlDollars)}</td></tr>`,
      )
      .join('');
    const html = `<!doctype html><html><head><title>${run.name} Report</title><style>body{font-family:system-ui,sans-serif;padding:24px;color:#0f172a}h1{font-size:18px;margin:0 0 4px}p{color:#475569;font-size:13px}table{width:100%;border-collapse:collapse;font-size:12px;margin-top:16px}th,td{border-bottom:1px solid #cbd5e1;padding:6px 8px;text-align:left}th{background:#f1f5f9}.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin:14px 0}.card{border:1px solid #cbd5e1;padding:10px;border-radius:6px}</style></head><body><h1>${run.name}</h1><p>${run.symbol} (${run.timeframe}) · ${run.startDate} to ${run.endDate}</p><div class="grid"><div class="card"><b>Net PnL</b><div>${fmtSignedDollars(run.netPnl)} (${run.returnPct}%)</div></div><div class="card"><b>Win Rate / PF</b><div>${run.winRatePct}% / ${run.profitFactor}</div></div><div class="card"><b>Sharpe / Max DD</b><div>${run.sharpeRatio} / -${run.maxDrawdownPct}%</div></div><div class="card"><b>Trades</b><div>${run.totalTrades} (${run.avgTradesPerMonth}/mo)</div></div></div><table><thead><tr><th>Side</th><th>Entry ${tzLabel}</th><th>Exit ${tzLabel}</th><th>Entry</th><th>Exit</th><th>Reason</th><th>PnL</th></tr></thead><tbody>${rowsHtml}</tbody></table><script>window.print();</script></body></html>`;
    const blob = new Blob([html], { type: 'text/html;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `deepgex_report_${run.symbol}_${run.startDate}.html`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const subTabs: Array<{ id: BacktestSubTab; label: string }> = [
    { id: 'manual', label: 'Manual Backtester' },
    { id: 'ai_pine', label: 'AI PineScript Creator' },
    { id: 'auto_pine', label: 'PineScript Auto Backtest' },
    { id: 'results', label: `Results${runs.length ? ` (${runs.length})` : ''}` },
    { id: 'monte_carlo', label: 'Monte Carlo' },
    { id: 'walk_forward', label: 'Walk-Forward & GEX' },
  ];

  return (
    <div className="space-y-4">
      {/* Sub-Tabs Navigation Ribbon */}
      <div className="dc-panel px-4 py-2.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {subTabs.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setSubTab(t.id)}
              className={`px-3 py-1.5 rounded text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                subTab === t.id
                  ? 'bg-sky-600 text-white shadow-sm'
                  : 'dc-subpanel text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-3 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
          <span>
            {symbol} · {scopedAvailableDays.length.toLocaleString()} days ({timeframe})
          </span>
          {session && (
            <span className="text-emerald-400 font-semibold">
              {session.candles.length} bars loaded
            </span>
          )}
        </div>
      </div>

      {availError && (
        <div className="border border-rose-500/40 bg-rose-500/10 rounded-lg px-4 py-2.5 text-xs text-rose-400">
          Availability error: {availError}
        </div>
      )}
      {sessionError && (
        <div className="border border-rose-500/40 bg-rose-500/10 rounded-lg px-4 py-2.5 text-xs text-rose-400">
          Session load error: {sessionError}
        </div>
      )}

      {/* ==================== 1. MANUAL BACKTESTER ==================== */}
      {subTab === 'manual' && (
        <div className="space-y-4">
          <section className="dc-panel p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Calendar className="w-4 h-4 text-sky-400" />
                <div>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Historical Date Range &amp; GEX / Greeks Replay ({symbol})
                  </h2>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Verified trading days available ({scopedAvailableDays[0] || '—'} → {scopedAvailableDays[scopedAvailableDays.length - 1] || '—'}).
                  </p>
                </div>
              </div>

              {session && (
                <div className="flex flex-wrap items-center gap-2">
                  <div className="inline-flex items-center gap-1 text-[11px] font-mono">
                    <span className="text-slate-400">TF:</span>
                    <select
                      value={timeframe}
                      onChange={(e) => void handleTimeframeChange(e.target.value as OrderflowTimeframe)}
                      disabled={sessionLoading}
                      className="px-2 py-1 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0d1118] text-slate-900 dark:text-slate-100"
                    >
                      {BT_TIMEFRAMES.map((tf) => (
                        <option key={tf} value={tf}>
                          {tf}
                        </option>
                      ))}
                    </select>
                  </div>
                  <button
                    type="button"
                    onClick={() => setPickerOpen((v) => !v)}
                    className="px-2.5 py-1 rounded border border-[var(--dc-border)] dc-subpanel text-[11px] font-medium text-slate-600 dark:text-slate-300"
                  >
                    {pickerOpen ? 'Compact Range' : 'Change Date Range'}
                  </button>
                </div>
              )}
            </div>

            {(pickerOpen || !session) && (() => {
              const greeksDays = availability?.greeks_days || [];
              const volumeDays = availability?.volume_days || [];
              const orderflowDays = availability?.orderflow_days || [];
              const matchedDays = availability?.matched_days || [];
              const matchedSet = new Set(matchedDays);
              const greeksSet = new Set(greeksDays);
              const ofSet = new Set(orderflowDays);
              const applyMatchedPreset = (mode: 'latest' | 'full' | '30d' | '90d' | '1y' | 'all') => {
                const base = matchedDays.length > 0 ? matchedDays : scopedAvailableDays;
                if (!base.length) return;
                if (mode === 'all') {
                  if (!scopedAvailableDays.length) return;
                  setStartDate(scopedAvailableDays[0]);
                  setEndDate(scopedAvailableDays[scopedAvailableDays.length - 1]);
                  return;
                }
                const last = base[base.length - 1];
                if (mode === 'full') {
                  setStartDate(base[0]);
                  setEndDate(last);
                  return;
                }
                const span = mode === 'latest' ? 10 : mode === '30d' ? 22 : mode === '90d' ? 64 : 252;
                setStartDate(base[Math.max(0, base.length - span)]);
                setEndDate(last);
              };

              return (
                <div className="space-y-3 pt-2 border-t border-[var(--dc-border)]">
                  {/* Step 1: Ticker + Coverage Summary */}
                  <div className="grid grid-cols-1 xl:grid-cols-[200px_1fr] gap-3 items-stretch">
                    <label className="flex flex-col gap-1 text-xs">
                      <span className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">1. Ticker</span>
                      <select
                        value={symbol}
                        onChange={(e) => onSymbolChange?.(e.target.value)}
                        disabled={!onSymbolChange}
                        className="px-2.5 py-2 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0d1118] font-mono font-semibold text-slate-900 dark:text-slate-100"
                      >
                        {MARKET_CATALOG.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.id} — {m.label}
                          </option>
                        ))}
                      </select>
                    </label>

                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px] font-mono tabular-nums">
                      <div className="dc-subpanel px-2.5 py-1.5 rounded border border-emerald-500/25">
                        <div className="text-[10px] text-emerald-400 font-sans font-semibold">Matched (GEX+Vol)</div>
                        <div className="text-sm font-bold text-slate-100">{(availability?.matched_count ?? matchedDays.length).toLocaleString()} d</div>
                        <div className="text-[9px] text-slate-400">{matchedDays[0] || '—'} → {matchedDays[matchedDays.length - 1] || '—'}</div>
                      </div>
                      <div className="dc-subpanel px-2.5 py-1.5 rounded border border-sky-500/25">
                        <div className="text-[10px] text-sky-400 font-sans font-semibold">Greeks / GEX Days</div>
                        <div className="text-sm font-bold text-slate-100">{greeksDays.length.toLocaleString()} d</div>
                        <div className="text-[9px] text-slate-400">From {availability?.greeks_earliest_date || greeksDays[0] || '—'}</div>
                      </div>
                      <div className="dc-subpanel px-2.5 py-1.5 rounded border border-amber-500/25">
                        <div className="text-[10px] text-amber-400 font-sans font-semibold">Volume / OHLCV</div>
                        <div className="text-sm font-bold text-slate-100">{volumeDays.length.toLocaleString()} d</div>
                        <div className="text-[9px] text-slate-400">From {availability?.volume_earliest_date || volumeDays[0] || '—'}</div>
                      </div>
                      <div className="dc-subpanel px-2.5 py-1.5 rounded border border-violet-500/25">
                        <div className="text-[10px] text-violet-400 font-sans font-semibold">Orderflow / Footprint</div>
                        <div className="text-sm font-bold text-slate-100">{orderflowDays.length.toLocaleString()} d</div>
                        <div className="text-[9px] text-slate-400">From {availability?.orderflow_earliest_date || orderflowDays[0] || '—'}</div>
                      </div>
                    </div>
                  </div>

                  {/* Step 2: Start/End Day & Timeframe */}
                  <div className="grid grid-cols-1 lg:grid-cols-[1.2fr_1fr] gap-4">
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">2. Start Day</span>
                        <select
                          value={startDate}
                          onChange={(e) => setStartDate(e.target.value)}
                          disabled={availLoading || !scopedAvailableDays.length}
                          className="px-2.5 py-1.5 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0d1118] font-mono text-slate-900 dark:text-slate-100"
                        >
                          {scopedAvailableDays
                            .slice(-800)
                            .reverse()
                            .map((d) => {
                              const tag = availability?.vault_days.includes(d)
                                ? ' ★ Vault'
                                : matchedSet.has(d) && ofSet.has(d)
                                  ? ' ● GEX+OF'
                                  : matchedSet.has(d)
                                    ? ' ✓ Matched'
                                    : greeksSet.has(d)
                                      ? ' GEX'
                                      : '';
                              return (
                                <option key={d} value={d}>
                                  {d}{tag}
                                </option>
                              );
                            })}
                        </select>
                      </label>

                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">End Day</span>
                        <select
                          value={endDate}
                          onChange={(e) => setEndDate(e.target.value)}
                          disabled={availLoading || !scopedAvailableDays.length}
                          className="px-2.5 py-1.5 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0d1118] font-mono text-slate-900 dark:text-slate-100"
                        >
                          {scopedAvailableDays
                            .slice(-800)
                            .reverse()
                            .map((d) => {
                              const tag = availability?.vault_days.includes(d)
                                ? ' ★ Vault'
                                : matchedSet.has(d) && ofSet.has(d)
                                  ? ' ● GEX+OF'
                                  : matchedSet.has(d)
                                    ? ' ✓ Matched'
                                    : greeksSet.has(d)
                                      ? ' GEX'
                                      : '';
                              return (
                                <option key={d} value={d}>
                                  {d}{tag}
                                </option>
                              );
                            })}
                        </select>
                      </label>

                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">Timeframe</span>
                        <select
                          value={timeframe}
                          onChange={(e) => void handleTimeframeChange(e.target.value as OrderflowTimeframe)}
                          disabled={sessionLoading}
                          className="px-2.5 py-1.5 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0d1118] font-mono text-slate-900 dark:text-slate-100"
                        >
                          {BT_TIMEFRAMES.map((tf) => (
                            <option key={tf} value={tf}>
                              {tf}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>

                    <div className="flex flex-wrap items-end justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1">
                        <button
                          type="button"
                          onClick={() => applyMatchedPreset('latest')}
                          className="px-2 py-1.5 rounded border border-emerald-500/40 bg-emerald-500/10 text-[11px] font-mono text-emerald-300 hover:bg-emerald-500/20"
                        >
                          Latest Matched
                        </button>
                        <button
                          type="button"
                          onClick={() => applyMatchedPreset('full')}
                          className="px-2 py-1.5 rounded border border-sky-500/40 bg-sky-500/10 text-[11px] font-mono text-sky-300 hover:bg-sky-500/20"
                        >
                          Full Matched
                        </button>
                        {[
                          { label: '30d', days: 22 },
                          { label: '90d', days: 64 },
                          { label: '1Y', days: 252 },
                        ].map((q) => (
                          <button
                            key={q.label}
                            type="button"
                            onClick={() => applyQuickWindow(q.days)}
                            className="px-2 py-1.5 rounded border border-[var(--dc-border)] dc-subpanel text-[11px] font-mono text-slate-700 dark:text-slate-300 hover:text-sky-400"
                          >
                            {q.label}
                          </button>
                        ))}
                        <button
                          type="button"
                          onClick={() => applyMatchedPreset('all')}
                          className="px-2 py-1.5 rounded border border-[var(--dc-border)] dc-subpanel text-[11px] font-mono text-slate-400 hover:text-white"
                        >
                          All
                        </button>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        {session && (
                          <button
                            type="button"
                            disabled={sessionLoading || availLoading || !startDate || !endDate}
                            onClick={() => void loadBacktestSession(undefined, undefined, undefined, true)}
                            title="Rebuild session bundle from latest imported Dukascopy, Binance aggTrades, Alpaca IEX, and GEX archives"
                            className="px-2.5 py-1.5 rounded border border-[var(--dc-border)] dc-subpanel hover:text-sky-400 text-xs font-medium transition-colors disabled:opacity-50 whitespace-nowrap"
                          >
                            Refresh Data
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={sessionLoading || availLoading || !startDate || !endDate}
                          onClick={() => void loadBacktestSession()}
                          className="px-4 py-1.5 rounded bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold transition-colors disabled:opacity-50 whitespace-nowrap"
                        >
                          {sessionLoading ? 'Loading History...' : session ? 'Reload Range' : 'Start Replay Session'}
                        </button>
                      </div>
                    </div>
                  </div>

                  {session?.data_summary && (
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] font-mono text-slate-300 bg-slate-900/50 border border-[var(--dc-border)] rounded px-3 py-1.5">
                      <span className="text-sky-400 font-semibold">{session.data_summary.total_bars.toLocaleString()} bars</span>
                      {session.data_summary.exact_footprint_bars > 0 && (
                        <span className="text-emerald-400">{session.data_summary.exact_footprint_bars.toLocaleString()} exact FP</span>
                      )}
                      {session.data_summary.proxy_footprint_bars > 0 && (
                        <span className="text-teal-300">{session.data_summary.proxy_footprint_bars.toLocaleString()} proxy FP</span>
                      )}
                      {session.data_summary.exchange_delta_bars > 0 && (
                        <span className="text-cyan-300">{session.data_summary.exchange_delta_bars.toLocaleString()} delta bars</span>
                      )}
                      {session.data_summary.sub_bar_profile_bars > 0 && (
                        <span className="text-slate-300">{session.data_summary.sub_bar_profile_bars.toLocaleString()} sub-bar vol</span>
                      )}
                      {session.data_summary.ohlcv_only_bars > 0 && (
                        <span className="text-slate-400">{session.data_summary.ohlcv_only_bars.toLocaleString()} OHLCV</span>
                      )}
                      <span className="text-slate-600">|</span>
                      <span className="text-emerald-300">
                        {session.data_summary.greeks_days_vault_exact + session.data_summary.greeks_days_eod_archive + session.data_summary.greeks_days_deribit_flow}d Greek OI
                      </span>
                      {session.data_summary.greeks_days_vol_only > 0 && (
                        <span className="text-amber-300">{session.data_summary.greeks_days_vol_only}d vol-only</span>
                      )}
                      <span className="text-violet-300">{session.data_summary.intraday_gex_frames.toLocaleString()} GEX/DEX frames</span>
                      {session.data_summary.depth_frames > 0 && (
                        <span className="text-amber-200">{session.data_summary.depth_frames.toLocaleString()} DOM frames</span>
                      )}
                    </div>
                  )}

                  {availability?.free_data_note && (
                    <div className="text-[11px] text-slate-400 bg-slate-900/40 border border-[var(--dc-border)] rounded px-3 py-1.5">
                      {availability.free_data_note}
                    </div>
                  )}
                </div>
              );
            })()}
          </section>

          {session && currentReplayBar && (
            <>
              <section className="dc-panel grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 divide-y sm:divide-y-0 sm:divide-x divide-[var(--dc-border)] overflow-hidden text-xs">
                {[
                  {
                    label: `Replay Clock (${getTimezoneSuffix(timezone)})`,
                    val: formatZoneStamp(currentReplayBar.t, timezone),
                    sub: `Bar ${replayIdx + 1}/${session.candles.length}${halfPhase === 1 ? ' · ½ Forming' : ''}`,
                    tone: 'text-sky-400',
                  },
                  {
                    label: 'Spot / 1-SD EM',
                    val: `${currentReplayBar.c.toFixed(2)}`,
                    sub: currentGreekProfile ? `±${currentGreekProfile.em_1sd.toFixed(2)} (${currentGreekProfile.iv_pct}% IV)` : '—',
                    tone: 'text-slate-900 dark:text-slate-100',
                  },
                  {
                    label: 'Call / Put Wall',
                    val: `${currentGreekProfile?.call_wall_nq ?? '—'} / ${currentGreekProfile?.put_wall_nq ?? '—'}`,
                    sub: `Gamma Flip ${currentGreekProfile?.gamma_flip_nq ?? '—'}`,
                    tone: 'text-amber-400',
                  },
                  {
                    label: 'Net GEX / DEX',
                    val: fmtMoney(currentGreekProfile?.net_gex),
                    sub:
                      currentGreekProfile?.mode === 'cboe_vol_only' || currentGreekProfile?.mode === 'cboe_vol_bsm'
                        ? `DEX ${fmtMoney(currentGreekProfile?.net_dex)} · NO FREE OI ARCHIVE`
                        : currentGreekProfile?.mode === 'eod_archive'
                          ? `DEX ${fmtMoney(currentGreekProfile?.net_dex)} · EOD OPTION ARCHIVE`
                          : `DEX ${fmtMoney(currentGreekProfile?.net_dex)}`,
                    tone: (currentGreekProfile?.net_gex ?? 0) >= 0 ? 'text-emerald-400' : 'text-rose-400',
                  },
                  {
                    label: 'Position / PnL',
                    val: openPosition ? `${openPosition.side} ${openPosition.qty}@${openPosition.entryPrice.toFixed(2)}` : 'FLAT',
                    sub: `Unreal ${fmtSignedDollars(manualStats.unrealized)} · Real ${fmtSignedDollars(manualStats.realized)}`,
                    tone: manualStats.unrealized >= 0 ? 'text-emerald-400' : 'text-rose-400',
                  },
                  {
                    label: 'Paper Equity',
                    val: `$${manualStats.equity.toLocaleString(undefined, { maximumFractionDigits: 0 })}`,
                    sub: `${manualTrades.length} closed trades · x${pointMultiplier}/pt`,
                    tone: manualStats.equity >= initialCapital ? 'text-emerald-400' : 'text-rose-400',
                  },
                ].map((c) => (
                  <div key={c.label} className="px-3 py-2 min-w-0">
                    <div className="flex items-center justify-between gap-1 text-[10px] text-slate-500 dark:text-slate-400 truncate">
                      <span className="truncate">{c.label}</span>
                      {c.label === 'Net GEX / DEX' &&
                        (currentGreekProfile?.mode === 'cboe_vol_only' || currentGreekProfile?.mode === 'cboe_vol_bsm') && (
                          <span className="px-1 py-0.2 rounded bg-amber-500/15 border border-amber-500/40 text-[9px] font-mono text-amber-300 shrink-0">
                            CBOE VOL ONLY
                          </span>
                        )}
                      {c.label === 'Net GEX / DEX' && currentGreekProfile?.mode === 'eod_archive' && (
                        <span className="px-1 py-0.2 rounded bg-emerald-500/15 border border-emerald-500/40 text-[9px] font-mono text-emerald-300 shrink-0">
                          REAL EOD OI
                        </span>
                      )}
                    </div>
                    <div className={`font-mono tabular-nums font-semibold truncate mt-0.5 ${c.tone}`}>{c.val}</div>
                    <div className="text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400 truncate">{c.sub}</div>
                  </div>
                ))}
              </section>

              <div className="dc-panel px-4 py-2.5 space-y-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => handleManualOrder('LONG')}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-semibold whitespace-nowrap shrink-0"
                    >
                      <TrendingUp className="w-3.5 h-3.5" />
                      <span>Buy / Long</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleManualOrder('SHORT')}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-rose-600 hover:bg-rose-500 text-white font-semibold whitespace-nowrap shrink-0"
                    >
                      <TrendingDown className="w-3.5 h-3.5" />
                      <span>Sell / Short</span>
                    </button>
                    {openPosition && (
                      <button
                        type="button"
                        onClick={() => closeManualPosition(currentReplayBar.c, currentReplayBar.t, 'MANUAL')}
                        className="px-3 py-1.5 rounded border border-amber-500/60 bg-amber-500/15 text-amber-300 font-semibold whitespace-nowrap shrink-0"
                      >
                        Flatten @ {currentReplayBar.c.toFixed(2)}
                      </button>
                    )}

                    <div className="flex items-center gap-2 ml-1 font-mono text-[11px]">
                      <label className="flex items-center gap-1 text-slate-400">
                        <span>Qty</span>
                        <input
                          type="number"
                          min={1}
                          value={orderQty}
                          onChange={(e) => setOrderQty(Math.max(1, Number(e.target.value) || 1))}
                          className="w-12 px-1.5 py-1 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0d1118] text-slate-900 dark:text-slate-100"
                        />
                      </label>
                      <label className="flex items-center gap-1 text-slate-400" title="Execution Stress: Slippage in ticks per side">
                        <span>Slip(t)</span>
                        <input
                          type="number"
                          step="0.25"
                          min={0}
                          value={slippageTicks}
                          onChange={(e) => setSlippageTicks(Math.max(0, Number(e.target.value) || 0))}
                          className="w-12 px-1.5 py-1 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0d1118] text-slate-900 dark:text-slate-100"
                        />
                      </label>
                      <label className="flex items-center gap-1 text-slate-400" title="Commission per side ($)">
                        <span>Comm$</span>
                        <input
                          type="number"
                          step="0.25"
                          min={0}
                          value={commissionPerSide}
                          onChange={(e) => setCommissionPerSide(Math.max(0, Number(e.target.value) || 0))}
                          className="w-12 px-1.5 py-1 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0d1118] text-slate-900 dark:text-slate-100"
                        />
                      </label>
                      <label className="flex items-center gap-1 text-slate-400" title="Intra-bar SL/TP tie-breaking assumption">
                        <span>Fill</span>
                        <select
                          value={fillAssumption}
                          onChange={(e) => setFillAssumption(e.target.value as FillAssumption)}
                          className="px-1.5 py-1 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0d1118] text-slate-900 dark:text-slate-100"
                        >
                          <option value="conservative">con</option>
                          <option value="polarity">pol</option>
                          <option value="optimistic">opt</option>
                        </select>
                      </label>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <div className="inline-flex items-center p-0.5 dc-subpanel" title="Step each candle in Full (1x) or Half (½) bars">
                      {([1, 0.5] as const).map((sm) => (
                        <button
                          key={sm}
                          type="button"
                          onClick={() => {
                            setStepMode(sm);
                            if (sm === 1 && halfPhase === 1) setHalfPhase(0);
                          }}
                          className={`px-2 py-0.5 rounded text-[11px] font-mono ${
                            stepMode === sm ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-slate-200'
                          }`}
                        >
                          {sm === 0.5 ? '½ Bar' : '1x Bar'}
                        </button>
                      ))}
                    </div>
                    <button
                      type="button"
                      onClick={stepBackReplayBar}
                      className="p-1.5 rounded border border-[var(--dc-border)] dc-subpanel text-slate-300 hover:text-white"
                      title={stepMode === 0.5 ? 'Step Back ½ Bar' : 'Step Back 1 Bar'}
                    >
                      <SkipBack className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setIsPlaying((p) => !p)}
                      className={`inline-flex items-center gap-1 px-3 py-1.5 rounded font-semibold ${
                        isPlaying ? 'bg-amber-600 text-white' : 'bg-sky-600 text-white'
                      }`}
                    >
                      {isPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                      <span>{isPlaying ? 'Pause' : 'Play'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={advanceReplayBar}
                      className="p-1.5 rounded border border-[var(--dc-border)] dc-subpanel text-slate-300 hover:text-white"
                      title={stepMode === 0.5 ? 'Step Forward ½ Bar' : 'Step Forward 1 Bar'}
                    >
                      <SkipForward className="w-3.5 h-3.5" />
                    </button>
                    <div className="inline-flex items-center p-0.5 dc-subpanel">
                      {([1, 5, 20] as const).map((sp) => (
                        <button
                          key={sp}
                          type="button"
                          onClick={() => setPlaySpeed(sp)}
                          className={`px-2 py-0.5 rounded text-[11px] font-mono ${
                            playSpeed === sp ? 'bg-sky-600 text-white' : 'text-slate-400'
                          }`}
                        >
                          {sp}x
                        </button>
                      ))}
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={Math.max(session.candles.length - 1, 0)}
                      value={replayIdx}
                      onChange={(e) => {
                        setIsPlaying(false);
                        setHalfPhase(0);
                        setReplayIdx(Number(e.target.value));
                      }}
                      className="w-24 accent-sky-500"
                      aria-label="Replay bar scrubber"
                    />
                    <button
                      type="button"
                      onClick={() => setShowFootprint((v) => !v)}
                      title="Toggle Footprint clusters inside candles (off shows OHLC candlesticks only)"
                      className={`inline-flex items-center gap-1 px-2.5 py-1 rounded border text-[11px] font-medium whitespace-nowrap ${
                        showFootprint
                          ? 'bg-sky-600/90 text-white border-sky-500'
                          : 'dc-subpanel border-[var(--dc-border)] text-slate-300 hover:text-white'
                      }`}
                    >
                      <span>{showFootprint ? 'Footprint: On' : 'Footprint: Off (OHLC)'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setManualSplitView((v) => !v)}
                      className={`inline-flex items-center gap-1 px-2.5 py-1 rounded border text-[11px] font-medium ${
                        manualSplitView
                          ? 'bg-sky-600 text-white border-sky-500'
                          : 'dc-subpanel border-[var(--dc-border)] text-slate-300 hover:text-white'
                      }`}
                      title="Split 2-Chart Synchronized MTF View"
                    >
                      <Columns className="w-3 h-3" />
                      <span>Split {manualSplitTf}</span>
                    </button>
                    {manualSplitView && (
                      <select
                        value={manualSplitTf}
                        onChange={(e) => setManualSplitTf(e.target.value as OrderflowTimeframe)}
                        className="px-2 py-1 rounded border border-[var(--dc-border)] bg-[#0d1118] text-[11px] font-mono text-slate-200"
                      >
                        {(['15m', '30m', '1h', '4h', '1d'] as OrderflowTimeframe[]).map((tf) => (
                          <option key={tf} value={tf}>
                            {tf}
                          </option>
                        ))}
                      </select>
                    )}

                    <button
                      type="button"
                      onClick={() => {
                        setJumpToBarActive((v) => !v);
                        setPendingClickMode(false);
                      }}
                      className={`inline-flex items-center gap-1 px-2.5 py-1 rounded border text-[11px] font-medium ${
                        jumpToBarActive
                          ? 'bg-amber-600 text-white border-amber-500'
                          : 'dc-subpanel border-[var(--dc-border)] text-slate-300 hover:text-white'
                      }`}
                      title="Click any revealed candle on the chart to rewind replay to that bar"
                    >
                      <Crosshair className="w-3 h-3" />
                      <span>{jumpToBarActive ? 'Click Bar...' : 'Jump to Bar'}</span>
                    </button>

                    <button
                      type="button"
                      disabled={!manualTrades.length}
                      onClick={handleSaveManualRunToResults}
                      className="px-3 py-1.5 rounded border border-emerald-500/50 bg-emerald-500/15 text-emerald-300 font-semibold disabled:opacity-40 whitespace-nowrap shrink-0"
                    >
                      Save ({manualTrades.length})
                    </button>
                    <button
                      type="button"
                      disabled={!session}
                      onClick={handleEndAndSaveManualSession}
                      title="Stop replay, flatten any open position at current price, and save session to Results"
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-semibold disabled:opacity-40 whitespace-nowrap shrink-0"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>End &amp; Save Session</span>
                    </button>
                  </div>
                </div>

                {/* Part 2.1 Pending Limit/Stop Orders + Part 2.2 Auto-BE / Trail + Part 2.4 Bookmarks */}
                <div className="pt-2 border-t border-[var(--dc-border)] flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-slate-400 font-sans">Bracket Order:</span>
                    <select
                      value={pendingOrderSide}
                      onChange={(e) => setPendingOrderSide(e.target.value as 'LONG' | 'SHORT')}
                      className="px-1.5 py-0.5 rounded border border-[var(--dc-border)] bg-[#0d1118] text-slate-200"
                    >
                      <option value="LONG">BUY</option>
                      <option value="SHORT">SELL</option>
                    </select>
                    <select
                      value={pendingOrderType}
                      onChange={(e) => setPendingOrderType(e.target.value as 'LIMIT' | 'STOP')}
                      className="px-1.5 py-0.5 rounded border border-[var(--dc-border)] bg-[#0d1118] text-slate-200"
                    >
                      <option value="LIMIT">LIMIT</option>
                      <option value="STOP">STOP</option>
                    </select>
                    <input
                      type="number"
                      step={tickSize}
                      value={pendingOrderPriceInput}
                      onChange={(e) => setPendingOrderPriceInput(e.target.value)}
                      placeholder={currentReplayBar.c.toFixed(2)}
                      className="w-24 px-1.5 py-0.5 rounded border border-[var(--dc-border)] bg-[#0d1118] text-slate-200"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const px = Number(pendingOrderPriceInput) || currentReplayBar.c;
                        placePendingBracketOrder(px);
                      }}
                      className="px-2 py-0.5 rounded border border-violet-500/50 bg-violet-500/15 text-violet-300 hover:bg-violet-500/25"
                    >
                      + Place
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setPendingClickMode((v) => !v);
                        setJumpToBarActive(false);
                      }}
                      className={`px-2 py-0.5 rounded border ${
                        pendingClickMode
                          ? 'bg-violet-600 text-white border-violet-500'
                          : 'border-[var(--dc-border)] text-slate-300 hover:text-white'
                      }`}
                    >
                      {pendingClickMode ? 'Click Chart Price...' : 'Click Chart'}
                    </button>
                    {pendingOrders.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setPendingOrders([])}
                        className="px-2 py-0.5 rounded border border-rose-500/40 text-rose-300"
                      >
                        Cancel ({pendingOrders.length})
                      </button>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {openPosition ? (
                      <div className="flex flex-wrap items-center gap-1.5 font-sans">
                        <button
                          type="button"
                          onClick={() =>
                            setOpenPosition((p) =>
                              p
                                ? {
                                    ...p,
                                    slPrice: snapPrice(p.entryPrice),
                                    beMoved: true,
                                    slTicks: 0,
                                  }
                                : p,
                            )
                          }
                          className="px-2 py-0.5 rounded border border-sky-500/40 bg-sky-500/10 text-sky-300 hover:bg-sky-500/20"
                          title="Manually snap Stop Loss to entry price"
                        >
                          Move SL to BE
                        </button>
                        <span className="text-[10.5px] text-slate-400 ml-1">Partial Close:</span>
                        {[0.25, 0.5, 0.75].map((pct) => (
                          <button
                            key={pct}
                            type="button"
                            onClick={() => handleManualPartialClose(pct)}
                            className="px-1.5 py-0.5 rounded border border-[var(--dc-border)] dc-subpanel text-slate-200 hover:text-amber-300 font-mono"
                          >
                            {Math.round(pct * 100)}%
                          </button>
                        ))}
                      </div>
                    ) : (
                      <span className="text-[10.5px] font-sans text-slate-500">
                        Manual TP/SL Only — drag lines on chart or edit multi-TP levels while in trade
                      </span>
                    )}
                  </div>
                </div>

                {/* Pre-Entry Risk Ticket */}
                {(() => {
                  const slPts = Number(defaultOffsets.slDist.toFixed(2));
                  const tpPts = Number(defaultOffsets.tpDist.toFixed(2));
                  const slDollars = slPts * orderQty * pointMultiplier;
                  const tpDollars = tpPts * orderQty * pointMultiplier;
                  const rr = slPts > 0 ? tpPts / slPts : 0;
                  return (
                    <div className="pt-1.5 border-t border-[var(--dc-border)] flex flex-wrap items-center gap-4 text-[11px] font-mono tabular-nums text-slate-300">
                      <span className="text-[10px] font-sans uppercase tracking-wider text-slate-400">
                        Pre-Entry Risk Ticket
                      </span>
                      <span>
                        Qty <strong className="text-sky-300">{orderQty}</strong>
                      </span>
                      <span className="text-rose-400">
                        SL {slPts} pts (-${slDollars.toFixed(0)})
                      </span>
                      <span className="text-emerald-400">
                        TP {tpPts} pts (+${tpDollars.toFixed(0)})
                      </span>
                      <span className="text-amber-300">Planned R:R {rr.toFixed(2)}:1</span>
                    </div>
                  );
                })()}

                {openPosition && (
                  <div className="pt-2 border-t border-[var(--dc-border)] flex flex-wrap items-center justify-between gap-3 text-[11px] font-mono">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <span className={openPosition.side === 'LONG' ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                        {openPosition.side} {openPosition.qty} @ {openPosition.entryPrice.toFixed(2)}
                      </span>

                      {openPosition.tpLevels.map((lvl, idx) => (
                        <div
                          key={lvl.id}
                          className={`flex items-center gap-1 px-1.5 py-0.5 rounded border ${
                            lvl.hit
                              ? 'border-slate-700/60 bg-slate-800/40 opacity-60'
                              : 'border-emerald-500/35 bg-emerald-500/5'
                          }`}
                        >
                          <span className={lvl.hit ? 'text-slate-400' : 'text-emerald-400 font-semibold'}>
                            TP{idx + 1}
                          </span>
                          <input
                            type="number"
                            step={tickSize}
                            disabled={Boolean(lvl.hit)}
                            value={lvl.price}
                            onChange={(e) => {
                              const v = Number(e.target.value);
                              if (Number.isFinite(v) && v > 0) {
                                const snapped = snapPrice(v);
                                setOpenPosition((p) =>
                                  p
                                    ? {
                                        ...p,
                                        tpLevels: p.tpLevels.map((item) =>
                                          item.id === lvl.id ? { ...item, price: snapped } : item,
                                        ),
                                      }
                                    : p,
                                );
                              }
                            }}
                            className="w-20 px-1 py-0.5 rounded border border-emerald-500/35 bg-[#0d1118] text-emerald-300"
                          />
                          <select
                            disabled={Boolean(lvl.hit)}
                            value={lvl.closePct}
                            onChange={(e) => {
                              const pct = Number(e.target.value) || 50;
                              setOpenPosition((p) =>
                                p
                                  ? {
                                      ...p,
                                      tpLevels: p.tpLevels.map((item) =>
                                        item.id === lvl.id ? { ...item, closePct: pct } : item,
                                      ),
                                    }
                                  : p,
                              );
                            }}
                            className="px-1 py-0.5 rounded border border-[var(--dc-border)] bg-[#0d1118] text-[10px] text-slate-300"
                          >
                            <option value={25}>25%</option>
                            <option value={33}>33%</option>
                            <option value={50}>50%</option>
                            <option value={100}>100%</option>
                          </select>
                          {!lvl.hit && (
                            <button
                              type="button"
                              onClick={() =>
                                setOpenPosition((p) =>
                                  p ? { ...p, tpLevels: p.tpLevels.filter((item) => item.id !== lvl.id) } : p,
                                )
                              }
                              className="px-1 text-slate-400 hover:text-rose-300"
                              title="Remove TP level"
                            >
                              ×
                            </button>
                          )}
                        </div>
                      ))}

                      <button
                        type="button"
                        onClick={() =>
                          setOpenPosition((p) => {
                            if (!p) return p;
                            const stepMult = 0.5 * (p.tpLevels.length + 1);
                            const nextTp = snapPrice(
                              p.side === 'LONG'
                                ? p.entryPrice + defaultOffsets.tpDist * stepMult
                                : p.entryPrice - defaultOffsets.tpDist * stepMult,
                            );
                            return {
                              ...p,
                              tpLevels: [
                                ...p.tpLevels,
                                {
                                  id: `tp_${Date.now()}_${p.tpLevels.length + 1}`,
                                  price: nextTp,
                                  closePct: 50,
                                  hit: false,
                                },
                              ],
                            };
                          })
                        }
                        className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded border border-emerald-500/40 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20"
                      >
                        <Plus className="w-3 h-3" />
                        <span>Add TP</span>
                      </button>

                      <div className="flex items-center gap-1.5">
                        <span className="text-rose-400 font-semibold">{openPosition.beMoved ? 'SL (BE)' : 'SL'}</span>
                        {openPosition.slPrice !== null ? (
                          <>
                            <input
                              type="number"
                              step={tickSize}
                              value={openPosition.slPrice}
                              onChange={(e) => {
                                const v = Number(e.target.value);
                                if (Number.isFinite(v) && v > 0) {
                                  const snapped = snapPrice(v);
                                  setOpenPosition((p) =>
                                    p
                                      ? {
                                          ...p,
                                          slPrice: snapped,
                                          slTicks: Number((Math.abs(p.entryPrice - snapped) / tickSize).toFixed(1)),
                                        }
                                      : p,
                                  );
                                }
                              }}
                              className="w-24 px-1.5 py-0.5 rounded border border-rose-500/40 bg-[#0d1118] text-rose-300"
                            />
                            <button
                              type="button"
                              onClick={() => setOpenPosition((p) => (p ? { ...p, slPrice: null, slTicks: 0 } : p))}
                              className="px-1.5 py-0.5 rounded border border-[var(--dc-border)] text-slate-400 hover:text-rose-300"
                              title="Remove SL line"
                            >
                              ×
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            onClick={() =>
                              setOpenPosition((p) => {
                                if (!p) return p;
                                const nextSl = snapPrice(p.side === 'LONG' ? p.entryPrice - defaultOffsets.slDist : p.entryPrice + defaultOffsets.slDist);
                                return { ...p, slPrice: nextSl, slTicks: Number((Math.abs(p.entryPrice - nextSl) / tickSize).toFixed(1)) };
                              })
                            }
                            className="px-2 py-0.5 rounded border border-rose-500/40 bg-rose-500/10 text-rose-300"
                          >
                            + Add SL
                          </button>
                        )}
                      </div>
                    </div>

                    <span className="text-slate-400 font-sans text-[11px]">
                      Drag green <span className="text-emerald-400 font-medium">TP</span> / red{' '}
                      <span className="text-rose-400 font-medium">SL</span> / pending bracket lines directly on chart
                    </span>
                  </div>
                )}
              </div>

              <div className={manualSplitView ? 'grid grid-cols-1 xl:grid-cols-2 gap-3' : 'space-y-3'}>
                <OrderflowFootprintChart
                  symbol={`${symbol} REPLAY`}
                  candles={replayCandles}
                  timeframe={timeframe}
                  bucketStep={bucketStep}
                  candleLimit={candleLimit}
                  endTs={currentReplayBar.t}
                  lastUpdatedMs={currentReplayBar.t}
                  autoRefresh={false}
                  historyBarsCount={replayCandles.length}
                  liveTicksCount={0}
                  localCachedCount={session.candles.length}
                  historySource={`${session.history_source} · ${currentGreekProfile?.source_label || ''}`}
                  gexLevels={histOverlay.gexLevels}
                  gexKeyLevels={histOverlay.gexKeyLevels}
                  depthFrames={sessionDepthFrames}
                  externalGexZoneFrames={session.intraday_gex_frames}
                  liveSpot={currentReplayBar.c}
                  callWallNq={currentGreekProfile?.call_wall_nq ?? null}
                  putWallNq={currentGreekProfile?.put_wall_nq ?? null}
                  gammaFlipNq={currentGreekProfile?.gamma_flip_nq ?? null}
                  netGex={currentGreekProfile?.net_gex ?? null}
                  netDex={currentGreekProfile?.net_dex ?? null}
                  tradeMarkers={manualMarkers}
                  priceLines={manualPriceLines}
                  positionZones={manualPositionZones}
                  preservePanOnEndTsChange={true}
                  showFootprint={showFootprint}
                  onShowFootprintChange={setShowFootprint}
                  syncHoverTs={manualSplitView ? manualSyncHoverTs : null}
                  onHoverCandleTsChange={manualSplitView ? setManualSyncHoverTs : undefined}
                  jumpToBarActive={jumpToBarActive || pendingClickMode}
                  cloudDrawings={cloudDrawingsBySym?.[symbol]}
                  cloudFixedVp={cloudFixedVpBySym?.[symbol] ?? null}
                  onCloudChartStateChange={handleSymbolCloudChartStateChange}
                  cloudPrefs={cloudPrefs}
                  onCloudPrefsChange={onCloudPrefsChange}
                  timezone={timezone}
                  onTimezoneChange={onTimezoneChange}
                  onBarClick={(bar, _idx, clickedPrice) => {
                    if (pendingClickMode) {
                      placePendingBracketOrder(clickedPrice);
                      return;
                    }
                    if (jumpToBarActive && session) {
                      const foundIdx = session.candles.findIndex((c) => c.t === bar.t);
                      if (foundIdx >= 0) {
                        setIsPlaying(false);
                        setHalfPhase(0);
                        setReplayIdx(foundIdx);
                        setJumpToBarActive(false);
                      }
                    }
                  }}
                  onPriceLineChange={handleManualPriceLineChange}
                  onTimeframeChange={(tf) => void handleTimeframeChange(tf)}
                  onBucketStepChange={(step) => setBucketStep(step)}
                  onCandleLimitChange={(lim) => setCandleLimit(lim)}
                  onEndTsChange={() => {
                    setIsPlaying(false);
                    setHalfPhase(0);
                    setReplayIdx(Math.max(session.candles.length - 1, 0));
                  }}
                />

                {manualSplitView && manualSplitCandles.length > 0 && (
                  <OrderflowFootprintChart
                    symbol={`${symbol} REPLAY SPLIT`}
                    candles={manualSplitCandles}
                    timeframe={manualSplitTf}
                    bucketStep={bucketStep}
                    candleLimit={Math.min(candleLimit, 24)}
                    endTs={manualSplitCandles[manualSplitCandles.length - 1].t}
                    lastUpdatedMs={manualSplitCandles[manualSplitCandles.length - 1].t}
                    autoRefresh={false}
                    historyBarsCount={manualSplitCandles.length}
                    liveTicksCount={0}
                    localCachedCount={manualSplitCandles.length}
                    historySource={`MTF ${manualSplitTf} Sync`}
                    gexLevels={histOverlay.gexLevels}
                    gexKeyLevels={histOverlay.gexKeyLevels}
                    depthFrames={sessionDepthFrames}
                    externalGexZoneFrames={session.intraday_gex_frames}
                    liveSpot={currentReplayBar.c}
                    callWallNq={currentGreekProfile?.call_wall_nq ?? null}
                    putWallNq={currentGreekProfile?.put_wall_nq ?? null}
                    gammaFlipNq={currentGreekProfile?.gamma_flip_nq ?? null}
                    netGex={currentGreekProfile?.net_gex ?? null}
                    netDex={currentGreekProfile?.net_dex ?? null}
                    tradeMarkers={manualMarkers}
                    priceLines={manualPriceLines}
                    positionZones={manualPositionZones}
                    preservePanOnEndTsChange={true}
                    showFootprint={showFootprint}
                    onShowFootprintChange={setShowFootprint}
                    syncHoverTs={manualSyncHoverTs}
                    onHoverCandleTsChange={setManualSyncHoverTs}
                    cloudDrawings={cloudDrawingsBySym?.[symbol]}
                    cloudFixedVp={cloudFixedVpBySym?.[symbol] ?? null}
                    onCloudChartStateChange={handleSymbolCloudChartStateChange}
                    cloudPrefs={cloudPrefs}
                    onCloudPrefsChange={onCloudPrefsChange}
                    timezone={timezone}
                    onTimezoneChange={onTimezoneChange}
                    onTimeframeChange={(tf) => setManualSplitTf(tf)}
                    onBucketStepChange={(step) => setBucketStep(step)}
                    onCandleLimitChange={() => {}}
                    onEndTsChange={() => {}}
                  />
                )}
              </div>
            </>
          )}
        </div>
      )}

      {/* ==================== 2. SMART MULTI-TURN AI PINESCRIPT CREATOR ==================== */}
      {subTab === 'ai_pine' && (
        <div className="space-y-4">
          {((aiProvidersStatus && !aiProvidersStatus.anyConfigured) || aiNeedsKeyAlert) && (
            <div className="border border-amber-500/50 bg-amber-500/10 rounded-lg p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="space-y-1">
                <div className="font-semibold text-amber-200 flex items-center gap-1.5">
                  <ShieldAlert className="w-4 h-4 text-amber-400" />
                  <span>AI API Key Required for Strategy Creator</span>
                </div>
                <p className="text-amber-300/90">
                  Connect any supported provider — Google Gemini, OpenAI (GPT), or Anthropic (Claude) — via your server .env file or Secrets to generate strategies.
                </p>
              </div>
              {onOpenAiSettings && (
                <button
                  type="button"
                  onClick={onOpenAiSettings}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold whitespace-nowrap shrink-0"
                >
                  <Settings className="w-3.5 h-3.5" />
                  <span>Go to Settings → AI Providers</span>
                </button>
              )}
            </div>
          )}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 items-stretch">
          {/* Conversational Parameter Architect */}
          <section className="dc-panel p-5 flex flex-col justify-between gap-4 min-h-[480px]">
            <div className="space-y-3 flex-1 flex flex-col min-h-0">
              <div className="flex items-center justify-between gap-2 border-b border-[var(--dc-border)] pb-3">
                <div className="flex items-center gap-2">
                  <Sparkles className="w-4 h-4 text-sky-400" />
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      AI Strategy Architect ({symbol} · {timeframe})
                    </h3>
                    <p className="text-[11px] text-slate-400">
                      Describe any setup naturally—casual phrasing or rough grammar works. AI compiles directly to runnable PineScript v5.
                    </p>
                  </div>
                </div>
                {aiMessages.length > 0 && (
                  <button
                    type="button"
                    onClick={resetAiConversation}
                    className="px-2.5 py-1 rounded border border-[var(--dc-border)] dc-subpanel text-[11px] text-slate-300 hover:text-white shrink-0"
                  >
                    New Strategy
                  </button>
                )}
              </div>

              <div
                ref={chatScrollRef}
                className="flex-1 overflow-y-auto space-y-3 pr-1 max-h-[360px]"
              >
                {aiMessages.length === 0 ? (
                  <div className="space-y-3 pt-1">
                    <div className="dc-subpanel p-3.5 text-xs text-slate-300 space-y-2">
                      <div className="font-semibold text-slate-100">Supported DeepGEX Strategy Variables &amp; Targets</div>
                      <p className="font-mono text-[11px] text-sky-400 leading-relaxed">
                        poc · vah · val · hvn_above · lvn_above · poc_rejection_long · poc_rejection_short · absorption · absorption_buy · absorption_sell · delta · cvd · vwap · ema9/21/50 · rsi14 · net_gex · net_dex · call_wall · put_wall · gamma_flip · near_cw · near_pw · near_flip · gex_bounce_long · gex_fade_short · abs_at_wall · positive_gex · negative_gex · above_flip · below_flip
                      </p>
                      <p className="text-[11px] text-slate-400">
                        Write in plain English—AI understands Volume Profile rejections (POC/VAH/VAL), absorption confirmation, and dynamic HVN/LVN take-profit targets.
                      </p>
                    </div>

                    <div className="space-y-1.5">
                      <div className="text-[11px] text-slate-400 font-medium">Starter ideas (click to test):</div>
                      {[
                        'backtest using a rejection at poc and use absorption as a confirmation and place tp at hvn or lvn',
                        'Buy when price breaks above gamma_flip and vwap with positive net_gex and positive delta.',
                        'Short Call Wall sweeps in positive GEX when RSI > 60 and seller delta triggers, with 25 ticks SL and 60 ticks TP.',
                      ].map((starter, i) => (
                        <button
                          key={i}
                          type="button"
                          onClick={() => void sendAiMessage(starter)}
                          className="w-full text-left px-3 py-2 rounded border border-[var(--dc-border)] dc-subpanel text-xs text-slate-300 hover:border-sky-500/60 hover:text-white transition-colors"
                        >
                          {starter}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  aiMessages.map((msg) => (
                    <div
                      key={msg.id}
                      className={`p-3 rounded-lg text-xs leading-relaxed ${
                        msg.role === 'user'
                          ? 'bg-sky-600/20 border border-sky-500/35 text-slate-100 ml-8'
                          : 'dc-subpanel border border-[var(--dc-border)] text-slate-200 mr-4'
                      }`}
                    >
                      <div className="text-[10px] font-mono uppercase tracking-wider text-slate-400 mb-1">
                        {msg.role === 'user' ? 'You' : 'AI Strategy Architect'}
                      </div>
                      <div className="whitespace-pre-wrap">{msg.content}</div>

                      {msg.missingQuestions && msg.missingQuestions.length > 0 && (
                        <ul className="mt-2 space-y-1 border-t border-[var(--dc-border)] pt-2 text-[11px] text-amber-300 list-disc list-inside">
                          {msg.missingQuestions.map((q, qi) => (
                            <li key={qi}>{q}</li>
                          ))}
                        </ul>
                      )}

                      {msg.quickSuggestions && msg.quickSuggestions.length > 0 && (
                        <div className="mt-2.5 flex flex-wrap gap-1.5">
                          {msg.quickSuggestions.map((sug, si) => (
                            <button
                              key={si}
                              type="button"
                              disabled={aiGenerating}
                              onClick={() => void sendAiMessage(sug)}
                              className="px-2.5 py-1 rounded border border-sky-500/40 bg-sky-500/10 hover:bg-sky-500/25 text-[11px] font-mono text-sky-300 transition-colors"
                            >
                              {sug}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  ))
                )}

                {aiGenerating && (
                  <div className="dc-subpanel p-3 text-xs text-sky-400 font-mono mr-8">
                    Analyzing parameters &amp; validating PineScript rules...
                  </div>
                )}
              </div>
            </div>

            <div className="space-y-2 border-t border-[var(--dc-border)] pt-3">
              {aiError && (
                <div className="border border-rose-500/40 bg-rose-500/10 rounded px-3 py-2 text-xs text-rose-400">
                  {aiError}
                </div>
              )}
              <div className="flex gap-2 items-end">
                <textarea
                  rows={2}
                  value={aiInput}
                  onChange={(e) => setAiInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void sendAiMessage();
                    }
                  }}
                  placeholder={
                    aiMessages.length > 0
                      ? 'Answer the AI question or refine TP/SL, entry rules, direction...'
                      : 'Describe your entry trigger, direction, Stop Loss & Take Profit...'
                  }
                  className="flex-1 p-2.5 rounded border border-[var(--dc-border)] bg-[#0b0e14] text-xs font-mono text-slate-100 focus:outline-none focus:ring-1 focus:ring-sky-500"
                />
                <button
                  type="button"
                  disabled={aiGenerating || !aiInput.trim()}
                  onClick={() => void sendAiMessage()}
                  className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold disabled:opacity-50 shrink-0"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>{aiMessages.length > 0 ? 'Reply' : 'Build'}</span>
                </button>
              </div>
            </div>
          </section>

          {/* Generated PineScript v5 Output */}
          <section className="dc-panel p-5 space-y-3 flex flex-col min-h-[480px]">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--dc-border)] pb-3">
              <div className="flex items-center gap-2 min-w-0">
                <Code2 className="w-4 h-4 text-emerald-400 shrink-0" />
                <h3 className="text-sm font-semibold text-slate-100 truncate">
                  {aiDraft ? aiDraft.name : 'Generated Runnable PineScript v5'}
                </h3>
              </div>
              {aiDraft && (
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => {
                      setPineName(aiDraft.name);
                      setPineCode(aiDraft.pineCode);
                      setSubTab('auto_pine');
                    }}
                    className="px-3 py-1.5 rounded border border-sky-500/50 bg-sky-500/15 hover:bg-sky-500/25 text-sky-300 text-xs font-semibold"
                  >
                    Open in Auto Backtest
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setPineName(aiDraft.name);
                      setPineCode(aiDraft.pineCode);
                      setSubTab('auto_pine');
                      void handleRunAutoBacktest(aiDraft.pineCode, aiDraft.name);
                    }}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold"
                  >
                    <Play className="w-3 h-3" />
                    <span>Run Now</span>
                  </button>
                </div>
              )}
            </div>

            {aiDraft ? (
              <>
                <p className="text-xs text-slate-400">{aiDraft.summary}</p>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-[11px] font-mono">
                  <div className="dc-subpanel p-2">
                    <div className="text-slate-500 text-[10px]">Risk Brackets</div>
                    <div className="text-emerald-400 font-semibold mt-0.5">
                      {aiDraft.stopLossTicks > 0 || aiDraft.takeProfitTicks > 0
                        ? `SL ${aiDraft.stopLossTicks}t · ${aiDraft.tpTarget && aiDraft.tpTarget !== 'NONE' ? `TP ${aiDraft.tpTarget}` : `TP ${aiDraft.takeProfitTicks}t`}`
                        : `SL ${aiDraft.stopLossPct}% · ${aiDraft.tpTarget && aiDraft.tpTarget !== 'NONE' ? `TP ${aiDraft.tpTarget}` : `TP ${aiDraft.takeProfitPct}%`}`}
                    </div>
                  </div>
                  <div className="dc-subpanel p-2 truncate">
                    <div className="text-slate-500 text-[10px]">Long Rules</div>
                    <div className="text-sky-300 truncate mt-0.5">
                      {aiDraft.longConditions.length ? aiDraft.longConditions.join(' & ') : 'Disabled'}
                    </div>
                  </div>
                  <div className="dc-subpanel p-2 truncate">
                    <div className="text-slate-500 text-[10px]">Short Rules</div>
                    <div className="text-rose-300 truncate mt-0.5">
                      {aiDraft.shortConditions.length ? aiDraft.shortConditions.join(' & ') : 'Disabled'}
                    </div>
                  </div>
                </div>
                <pre className="flex-1 max-h-[340px] overflow-auto p-3.5 rounded border border-[var(--dc-border)] bg-[#0b0e14] text-[11.5px] font-mono text-slate-200 leading-relaxed">
                  {aiDraft.pineCode}
                </pre>
              </>
            ) : (
              <div className="flex-1 flex flex-col items-center justify-center border border-dashed border-[var(--dc-border)] rounded-lg p-8 text-center space-y-2">
                <HelpCircle className="w-7 h-7 text-slate-500" />
                <div className="text-xs font-medium text-slate-300">
                  {aiMessages.length > 0
                    ? 'Waiting on your parameter answers before generating PineScript...'
                    : 'No PineScript generated yet'}
                </div>
                <p className="text-[11px] text-slate-500 max-w-sm">
                  Answer any follow-up questions from the AI Strategy Architect on the left (such as exact Stop Loss and Take Profit placement) to unlock valid, runnable PineScript v5 code.
                </p>
              </div>
            )}
          </section>
          </div>
        </div>
      )}

      {/* ==================== 3. PURE PINESCRIPT CODE AUTO BACKTEST ==================== */}
      {subTab === 'auto_pine' && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 lg:grid-cols-[1.2fr_0.8fr] gap-4">
            <section className="dc-panel p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      PineScript v5 Auto Backtest ({symbol} · {timeframe})
                    </h3>
                    {availability && (
                      <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/35 text-emerald-300">
                        {(availability.matched_count ?? availability.matched_days?.length ?? 0).toLocaleString()} GEX+Vol matched days
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-slate-400">
                    Runs directly over your matched GEX, DEX, Greeks, Orderflow, and Volume history ({startDate || '—'} → {endDate || '—'}).
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {(() => {
                    const savedList = loadSavedPineIndicators();
                    return savedList.length > 0 ? (
                      <select
                        defaultValue=""
                        onChange={(e) => {
                          const hit = savedList.find((x) => x.id === e.target.value);
                          if (hit) setPineCode(hit.code);
                          e.target.value = '';
                        }}
                        className="px-2 py-1.5 rounded border border-emerald-500/40 bg-[#0b0e14] text-xs text-emerald-300 font-mono focus:outline-none"
                        title="Load a custom PineScript v5 script saved from the chart Indicators tab"
                      >
                        <option value="">Load My Script ({savedList.length})</option>
                        {savedList.map((sc) => (
                          <option key={sc.id} value={sc.id}>
                            {sc.name}
                          </option>
                        ))}
                      </select>
                    ) : null;
                  })()}
                  <button
                    type="button"
                    disabled={!pineCode.trim()}
                    onClick={() => {
                      const trimmed = pineCode.trim();
                      if (!trimmed) return;
                      const header = parsePineHeader(trimmed);
                      const existing = loadSavedPineIndicators();
                      const matchIdx = existing.findIndex((x) => x.name === header.title);
                      const nextItem = {
                        id: matchIdx >= 0 ? existing[matchIdx].id : `pine_${Date.now()}`,
                        name: header.title,
                        code: trimmed,
                        enabled: true,
                        overlay: header.overlay,
                        updatedAt: Date.now(),
                      };
                      const next =
                        matchIdx >= 0
                          ? existing.map((x, idx) => (idx === matchIdx ? nextItem : x))
                          : [nextItem, ...existing];
                      savePineIndicators(next);
                      setAutoError('');
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-emerald-500/40 dc-subpanel text-xs text-emerald-300 hover:text-emerald-200 disabled:opacity-40"
                    title="Save this PineScript v5 script to your chart Indicators tab so it plots live and stays synced"
                  >
                    <span>Save to Indicators</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setSubTab('ai_pine')}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-[var(--dc-border)] dc-subpanel text-xs text-sky-400 hover:text-sky-300"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>Create with AI</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setRuleBuilderOpen((v) => !v)}
                    className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded border text-xs ${
                      ruleBuilderOpen
                        ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-300'
                        : 'border-[var(--dc-border)] dc-subpanel text-slate-300 hover:text-white'
                    }`}
                  >
                    <Layers className="w-3.5 h-3.5" />
                    <span>Rule Blocks</span>
                  </button>
                  <button
                    type="button"
                    disabled={!pineCode.trim()}
                    onClick={handleSavePineVersion}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-[var(--dc-border)] dc-subpanel text-xs text-slate-300 hover:text-white disabled:opacity-40"
                    title="Save snapshot to PineScript Version History"
                  >
                    <History className="w-3.5 h-3.5" />
                    <span>Save Ver</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setVersionsOpen((v) => !v)}
                    className="inline-flex items-center gap-1 px-2 py-1.5 rounded border border-[var(--dc-border)] dc-subpanel text-xs text-slate-300 hover:text-white"
                  >
                    <span>Versions ({pineVersions.length})</span>
                  </button>
                  <button
                    type="button"
                    disabled={sessionLoading || !pineCode.trim()}
                    onClick={() => void handleRunOptimizer()}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded border border-violet-500/50 bg-violet-500/15 hover:bg-violet-500/25 text-violet-300 text-xs font-semibold disabled:opacity-40"
                  >
                    <Sliders className="w-3.5 h-3.5" />
                    <span>Optimize Grid</span>
                  </button>
                  <button
                    type="button"
                    disabled={sessionLoading || !pineCode.trim()}
                    onClick={() => void handleRunAutoBacktest()}
                    className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold disabled:opacity-40"
                  >
                    <Play className="w-3.5 h-3.5" />
                    <span>{sessionLoading ? 'Loading History...' : 'Run PineScript Backtest'}</span>
                  </button>
                </div>
              </div>

              {/* #87 No-Code GEX & Orderflow Rule Builder */}
              {ruleBuilderOpen && (
                <div className="dc-subpanel p-2.5 space-y-2 text-[11px] border border-emerald-500/30">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-emerald-300">No-Code GEX &amp; Orderflow Rule Blocks</span>
                    <div className="inline-flex items-center p-0.5 rounded border border-[var(--dc-border)] bg-[#0b0e14]">
                      {(['LONG', 'SHORT'] as const).map((sd) => (
                        <button
                          key={sd}
                          type="button"
                          onClick={() => setRuleBuilderSide(sd)}
                          className={`px-2 py-0.5 rounded text-[10px] font-mono font-semibold ${
                            ruleBuilderSide === sd
                              ? sd === 'LONG'
                                ? 'bg-emerald-600 text-white'
                                : 'bg-rose-600 text-white'
                              : 'text-slate-400'
                          }`}
                        >
                          Append to {sd}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5 font-mono">
                    {[
                      { label: 'Net GEX > 0', expr: 'net_gex > 0' },
                      { label: 'Net GEX < 0', expr: 'net_gex < 0' },
                      { label: 'Call Wall Dist ≤ 15', expr: 'call_wall_dist <= 15' },
                      { label: 'Put Wall Dist ≤ 15', expr: 'put_wall_dist <= 15' },
                      { label: 'Above Gamma Flip', expr: 'close > gamma_flip' },
                      { label: 'Below Gamma Flip', expr: 'close < gamma_flip' },
                      { label: 'Bar Delta > 200', expr: 'bar_delta > 200' },
                      { label: 'Bar Delta < -200', expr: 'bar_delta < -200' },
                      { label: 'CVD Slope > 0', expr: 'cvd_slope > 0' },
                      { label: 'Bid Absorption', expr: 'absorption_buy' },
                      { label: 'Ask Absorption', expr: 'absorption_sell' },
                      { label: 'POC Rejection (L)', expr: 'poc_rejection_long' },
                    ].map((blk) => (
                      <button
                        key={blk.label}
                        type="button"
                        onClick={() => injectRuleBlockIntoPine(blk.expr)}
                        className="px-2 py-1 rounded border border-[var(--dc-border)] bg-[#0b0e14] hover:border-sky-500/60 text-slate-200 text-[10.5px]"
                      >
                        + {blk.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* #86 Strategy Version History & Line Diff */}
              {versionsOpen && (
                <div className="dc-subpanel p-3 space-y-2 text-xs border border-[var(--dc-border)]">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-slate-200">Saved Strategy Snapshots &amp; Diff</span>
                    <button
                      type="button"
                      onClick={() => setVersionsOpen(false)}
                      className="text-[11px] text-slate-400 hover:text-white"
                    >
                      Close ×
                    </button>
                  </div>
                  {pineVersions.length === 0 ? (
                    <div className="text-[11px] text-slate-400">No versions saved yet. Click Save Ver to capture snapshots.</div>
                  ) : (
                    <div className="space-y-1.5 max-h-40 overflow-y-auto">
                      {pineVersions.map((ver) => (
                        <div key={ver.id} className="flex flex-wrap items-center justify-between gap-2 px-2 py-1 rounded border border-[var(--dc-border)] bg-[#0b0e14] text-[11px] font-mono">
                          <span className="text-slate-200 truncate">
                            {ver.label} · <span className="text-slate-400">{formatZoneStamp(ver.createdAt, timezone)}</span>
                          </span>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => setDiffSnapshotId((id) => (id === ver.id ? null : ver.id))}
                              className="px-2 py-0.5 rounded border border-sky-500/40 text-sky-300 hover:bg-sky-500/15"
                            >
                              {diffSnapshotId === ver.id ? 'Hide Diff' : 'Diff'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setPineCode(ver.code)}
                              className="px-2 py-0.5 rounded border border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/15"
                            >
                              Restore
                            </button>
                            <button
                              type="button"
                              onClick={() => setPineVersions((prev) => prev.filter((x) => x.id !== ver.id))}
                              className="px-1.5 py-0.5 rounded text-rose-400 hover:bg-rose-500/15"
                            >
                              ×
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                  {diffSnapshotId && (() => {
                    const targetVer = pineVersions.find((v) => v.id === diffSnapshotId);
                    if (!targetVer) return null;
                    const diffRows = computeLineDiff(targetVer.code, pineCode);
                    return (
                      <div className="max-h-44 overflow-y-auto rounded border border-[var(--dc-border)] bg-[#080a0e] p-2 font-mono text-[10.5px] space-y-0.5">
                        {diffRows.map((dr, idx) => (
                          <div
                            key={idx}
                            className={
                              dr.kind === 'add'
                                ? 'bg-emerald-500/15 text-emerald-300 px-1'
                                : dr.kind === 'del'
                                  ? 'bg-rose-500/15 text-rose-300 px-1'
                                  : 'text-slate-400 px-1'
                            }
                          >
                            {dr.kind === 'add' ? '+ ' : dr.kind === 'del' ? '- ' : '  '}
                            {dr.text}
                          </div>
                        ))}
                      </div>
                    );
                  })()}
                </div>
              )}

              <textarea
                rows={13}
                value={pineCode}
                onChange={(e) => {
                  setPineCode(e.target.value);
                  setAutoError('');
                }}
                spellCheck={false}
                placeholder={`//@version=5\nstrategy("My Custom Strategy", overlay=true, default_qty_value=1)\nstrategy.risk.max_intraday_loss(1500, strategy.cash)\n\nstopLossTicks   = input.int(20, "SL Ticks")\ntakeProfitTicks = input.int(40, "TP Ticks")\n\nema9  = ta.ema(close, 9)\nema21 = ta.ema(close, 21)\nlongCond  = close > gamma_flip and ema9 > ema21 and delta > 0\nshortCond = close < gamma_flip and ema9 < ema21 and delta < 0\n\nif (longCond)\n    strategy.entry("L", strategy.long)\nif (shortCond)\n    strategy.entry("S", strategy.short)`}
                className="w-full p-3 rounded border border-[var(--dc-border)] bg-[#0b0e14] text-[11.5px] font-mono text-slate-100 leading-relaxed focus:outline-none focus:ring-1 focus:ring-sky-500"
              />

              {/* Live PineScript Rule Parser Inspector */}
              <div className="dc-subpanel p-2.5 text-[11px] font-mono flex flex-wrap items-center justify-between gap-2">
                {pineCode.trim() ? (
                  <>
                    <div className="flex flex-wrap items-center gap-3">
                      <span className={parsedPinePreview.isValid ? 'text-emerald-400 font-semibold flex items-center gap-1' : 'text-amber-400'}>
                        {parsedPinePreview.isValid && <CheckCircle2 className="w-3.5 h-3.5" />}
                        {parsedPinePreview.strategyTitle}
                      </span>
                      <span className="text-slate-400">
                        Long: <span className="text-sky-300">{parsedPinePreview.longConditions.join(' & ') || '—'}</span>
                      </span>
                      <span className="text-slate-400">
                        Short: <span className="text-rose-300">{parsedPinePreview.shortConditions.join(' & ') || '—'}</span>
                      </span>
                    </div>
                    <span className="text-slate-300">
                      {parsedPinePreview.stopLossTicks !== null
                        ? `SL ${parsedPinePreview.stopLossTicks}t`
                        : parsedPinePreview.stopLossPct !== null
                          ? `SL ${parsedPinePreview.stopLossPct}%`
                          : 'SL 0.6%'}{' '}
                      ·{' '}
                      {parsedPinePreview.tpTarget !== 'NONE'
                        ? `TP @ ${parsedPinePreview.tpTarget}`
                        : parsedPinePreview.takeProfitTicks !== null
                          ? `TP ${parsedPinePreview.takeProfitTicks}t`
                          : parsedPinePreview.takeProfitPct !== null
                            ? `TP ${parsedPinePreview.takeProfitPct}%`
                            : 'TP 1.4%'}
                      {(parsedPinePreview.trailingStopTicks || overrideTrailTicks) && ` · Trail ${overrideTrailTicks || parsedPinePreview.trailingStopTicks}t`}
                      {(parsedPinePreview.breakevenTriggerTicks || overrideBeTicks) && ` · BE ${overrideBeTicks || parsedPinePreview.breakevenTriggerTicks}t`}
                      {(parsedPinePreview.exitEod || overrideExitEod) && ' · EOD'}
                      {parsedPinePreview.riskRules.maxIntradayLossDollars !== null &&
                        ` · MaxDayLoss $${parsedPinePreview.riskRules.maxIntradayLossDollars}`}
                      {parsedPinePreview.riskRules.maxIntradayLossPct !== null &&
                        ` · MaxDayLoss ${parsedPinePreview.riskRules.maxIntradayLossPct}%`}
                      {parsedPinePreview.riskRules.maxPositionSize !== null &&
                        ` · MaxPos ${parsedPinePreview.riskRules.maxPositionSize}`}
                      {parsedPinePreview.riskRules.maxConsLossDays !== null &&
                        ` · MaxLossDays ${parsedPinePreview.riskRules.maxConsLossDays}`}
                    </span>
                  </>
                ) : (
                  <span className="text-slate-500">
                    Waiting for PineScript code — no preset strategies active. Paste code or generate one with AI.
                  </span>
                )}
              </div>

              {autoError && (
                <div className="border border-rose-500/40 bg-rose-500/10 rounded px-3 py-2 text-xs text-rose-400">
                  {autoError}
                </div>
              )}
            </section>

            <section className="dc-panel p-4 space-y-3 text-xs">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Execution Parameters &amp; Date Window
              </h3>
              <div className="grid grid-cols-2 gap-3 font-mono">
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-slate-400">Start Day (Available)</span>
                  <select
                    value={startDate}
                    onChange={(e) => setStartDate(e.target.value)}
                    className="px-2 py-1.5 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0d1118] text-slate-900 dark:text-slate-100"
                  >
                    {scopedAvailableDays
                      .slice(-400)
                      .reverse()
                      .map((d) => (
                        <option key={d} value={d}>
                          {d}
                        </option>
                      ))}
                  </select>
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-slate-400">End Day (Available)</span>
                  <select
                    value={endDate}
                    onChange={(e) => setEndDate(e.target.value)}
                    className="px-2 py-1.5 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0d1118] text-slate-900 dark:text-slate-100"
                  >
                    {scopedAvailableDays
                      .slice(-400)
                      .reverse()
                      .map((d) => (
                        <option key={d} value={d}>
                          {d}
                        </option>
                      ))}
                  </select>
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-slate-400">Timeframe</span>
                  <select
                    value={timeframe}
                    onChange={(e) => void handleTimeframeChange(e.target.value as OrderflowTimeframe)}
                    className="px-2 py-1.5 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0d1118] text-slate-900 dark:text-slate-100"
                  >
                    {BT_TIMEFRAMES.map((tf) => (
                      <option key={tf} value={tf}>
                        {tf}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-slate-400">Initial Capital ($)</span>
                  <input
                    type="number"
                    min={1000}
                    step={5000}
                    value={initialCapital}
                    onChange={(e) => setInitialCapital(Math.max(1000, Number(e.target.value) || 100000))}
                    className="px-2 py-1.5 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0d1118] text-slate-900 dark:text-slate-100"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-slate-400">Default Qty (fallback)</span>
                  <input
                    type="number"
                    min={1}
                    value={orderQty}
                    onChange={(e) => setOrderQty(Math.max(1, Number(e.target.value) || 1))}
                    className="px-2 py-1.5 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0d1118] text-slate-900 dark:text-slate-100"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-slate-400">Run Label (optional)</span>
                  <input
                    type="text"
                    value={pineName}
                    onChange={(e) => setPineName(e.target.value)}
                    placeholder="Auto from strategy()"
                    className="px-2 py-1.5 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0d1118] text-slate-900 dark:text-slate-100"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-slate-400">HTF Confluence Filter</span>
                  <select
                    value={htfTimeframe}
                    onChange={(e) => setHtfTimeframe(e.target.value as OrderflowTimeframe | 'none')}
                    className="px-2 py-1.5 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0d1118] text-slate-900 dark:text-slate-100"
                  >
                    <option value="none">Off (Single TF)</option>
                    <option value="15m">15m HTF Trend</option>
                    <option value="1h">1h HTF Trend</option>
                    <option value="4h">4h HTF Trend</option>
                    <option value="1d">1D HTF Trend</option>
                  </select>
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-slate-400">Comm / Side ($)</span>
                  <input
                    type="number"
                    min={0}
                    step={0.25}
                    value={commissionPerSide}
                    onChange={(e) => setCommissionPerSide(Math.max(0, Number(e.target.value) || 0))}
                    className="px-2 py-1.5 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0d1118] text-slate-900 dark:text-slate-100"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-slate-400">Spread (ticks)</span>
                  <input
                    type="number"
                    min={0}
                    step={0.25}
                    value={spreadTicks}
                    onChange={(e) => setSpreadTicks(Math.max(0, Number(e.target.value) || 0))}
                    className="px-2 py-1.5 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0d1118] text-slate-900 dark:text-slate-100"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-slate-400">Slippage (ticks/side)</span>
                  <input
                    type="number"
                    min={0}
                    step={0.25}
                    value={slippageTicks}
                    onChange={(e) => setSlippageTicks(Math.max(0, Number(e.target.value) || 0))}
                    className="px-2 py-1.5 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0d1118] text-slate-900 dark:text-slate-100"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-slate-400">Fill Assumption</span>
                  <select
                    value={fillAssumption}
                    onChange={(e) => setFillAssumption(e.target.value as FillAssumption)}
                    className="px-2 py-1.5 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0d1118] text-slate-900 dark:text-slate-100"
                  >
                    <option value="conservative">Conservative (SL First)</option>
                    <option value="polarity">Candle Polarity</option>
                    <option value="optimistic">Optimistic (TP First)</option>
                  </select>
                </label>
              </div>

              {/* Part 3.1: Trailing Stop, Breakeven, EOD, Cooldown & Daily Cap Overrides */}
              <div className="pt-2.5 border-t border-[var(--dc-border)] space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold text-slate-300">Advanced Exit &amp; Risk Rules</span>
                  <button
                    type="button"
                    onClick={syncExitOverridesIntoPine}
                    disabled={!pineCode.trim()}
                    className="text-[10.5px] font-mono text-sky-400 hover:underline disabled:opacity-40"
                  >
                    Sync Exits into Pine
                  </button>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 font-mono text-[11px]">
                  <label className="flex flex-col gap-1">
                    <span className="text-[10px] text-slate-400">Trail (ticks)</span>
                    <input
                      type="number"
                      min={0}
                      placeholder="Off"
                      value={overrideTrailTicks}
                      onChange={(e) => setOverrideTrailTicks(e.target.value)}
                      className="px-2 py-1 rounded border border-[var(--dc-border)] bg-[#0d1118] text-slate-100"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-[10px] text-slate-400">BE Trigger (t)</span>
                    <input
                      type="number"
                      min={0}
                      placeholder="Off"
                      value={overrideBeTicks}
                      onChange={(e) => setOverrideBeTicks(e.target.value)}
                      className="px-2 py-1 rounded border border-[var(--dc-border)] bg-[#0d1118] text-slate-100"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-[10px] text-slate-400">Cooldown (bars)</span>
                    <input
                      type="number"
                      min={0}
                      placeholder="0"
                      value={overrideCooldownBars}
                      onChange={(e) => setOverrideCooldownBars(e.target.value)}
                      className="px-2 py-1 rounded border border-[var(--dc-border)] bg-[#0d1118] text-slate-100"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-[10px] text-slate-400">Max Trades/Day</span>
                    <input
                      type="number"
                      min={0}
                      placeholder="Unlim"
                      value={overrideMaxPerDay}
                      onChange={(e) => setOverrideMaxPerDay(e.target.value)}
                      className="px-2 py-1 rounded border border-[var(--dc-border)] bg-[#0d1118] text-slate-100"
                    />
                  </label>
                </div>
                <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={overrideExitEod}
                    onChange={(e) => setOverrideExitEod(e.target.checked)}
                    className="accent-sky-500"
                  />
                  <span>Flatten open trades at EOD session roll</span>
                </label>
              </div>

              {/* #81 Multi-Symbol Portfolio Backtest Selector */}
              <div className="pt-2.5 border-t border-[var(--dc-border)] space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-slate-300">
                    Multi-Symbol Portfolio Basket ({portfolioSymbols.length} selected)
                  </span>
                  <button
                    type="button"
                    disabled={portfolioRunning || !pineCode.trim() || portfolioSymbols.length < 2}
                    onClick={() => void handleRunPortfolioBacktest()}
                    className="px-2.5 py-1 rounded border border-amber-500/50 bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 text-[11px] font-semibold disabled:opacity-40"
                  >
                    {portfolioRunning ? 'Running Portfolio...' : `Run Portfolio (${portfolioSymbols.join('+')})`}
                  </button>
                </div>
                <div className="flex flex-wrap gap-1.5 font-mono text-[11px]">
                  {(['NQ', 'ES', 'GC', 'BTC'] as const).map((sym) => {
                    const checked = portfolioSymbols.includes(sym);
                    return (
                      <label
                        key={sym}
                        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded border cursor-pointer ${
                          checked
                            ? 'border-sky-500/60 bg-sky-500/15 text-sky-300'
                            : 'border-[var(--dc-border)] bg-[#0d1118] text-slate-400'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            if (e.target.checked) {
                              setPortfolioSymbols((prev) => [...prev, sym]);
                            } else {
                              setPortfolioSymbols((prev) => (prev.length > 1 ? prev.filter((x) => x !== sym) : prev));
                            }
                          }}
                          className="accent-sky-500"
                        />
                        <span>{sym}</span>
                      </label>
                    );
                  })}
                </div>
                {portfolioBreakdown.length > 0 && (
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1 font-mono text-[11px]">
                    {portfolioBreakdown.map((pb) => (
                      <div key={pb.symbol} className="dc-subpanel p-2">
                        <div className="text-[10px] text-slate-400">{pb.symbol} · {pb.trades}T ({pb.winRatePct}%)</div>
                        <div className={`font-semibold ${pb.netPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                          {fmtSignedDollars(pb.netPnl)}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {activeRun && (
                <div className="pt-3 border-t border-[var(--dc-border)] space-y-2">
                  <div className="flex items-center justify-between text-[11px] text-slate-400">
                    <span>Latest Run Summary</span>
                    <button
                      type="button"
                      onClick={() => setSubTab('results')}
                      className="text-sky-400 hover:underline font-medium"
                    >
                      View Full Results →
                    </button>
                  </div>
                  <div className="grid grid-cols-3 gap-2 font-mono">
                    <div className="dc-subpanel p-2">
                      <div className="text-[10px] text-slate-400">Total PnL</div>
                      <div className={`text-sm font-semibold ${activeRun.netPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                        {fmtSignedDollars(activeRun.netPnl)}
                      </div>
                    </div>
                    <div className="dc-subpanel p-2">
                      <div className="text-[10px] text-slate-400">Trades / Mo</div>
                      <div className="text-sm font-semibold text-slate-100">
                        {activeRun.totalTrades} · {activeRun.avgTradesPerMonth}/mo
                      </div>
                    </div>
                    <div className="dc-subpanel p-2">
                      <div className="text-[10px] text-slate-400">Sharpe / R:R</div>
                      <div className="text-sm font-semibold text-sky-400">
                        {activeRun.sharpeRatio} · {activeRun.rewardRiskRatio ?? activeRun.realizedPayoffRatio ?? '—'}R
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </section>
          </div>

          {/* Part 3.2: Parameter Grid Optimizer Results */}
          {optimizerOpen && optimizerResults.length > 0 && (
            <section className="dc-panel p-4 space-y-2.5">
              <div className="flex items-center justify-between">
                <div>
                  <h4 className="text-xs font-semibold text-slate-100">
                    Grid Optimizer Top Combinations ({optimizerResults.length} tested)
                  </h4>
                  <p className="text-[11px] text-slate-400">
                    Ranked by Sharpe Ratio &amp; Net PnL. Click Apply to inject parameters directly into your PineScript and run.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setOptimizerOpen(false)}
                  className="text-xs text-slate-400 hover:text-white"
                >
                  Close ×
                </button>
              </div>
              <div className="overflow-x-auto max-h-60 overflow-y-auto border border-[var(--dc-border)] rounded">
                <table className="w-full text-xs text-left font-mono tabular-nums">
                  <thead className="bg-[#151b26] text-slate-400 border-b border-[var(--dc-border)] sticky top-0">
                    <tr>
                      <th className="py-1.5 px-3">Rank</th>
                      <th className="py-1.5 px-3">SL / TP Ticks</th>
                      <th className="py-1.5 px-3">Exit Rule</th>
                      <th className="py-1.5 px-3 text-right">Trades</th>
                      <th className="py-1.5 px-3 text-right">Win %</th>
                      <th className="py-1.5 px-3 text-right">PF</th>
                      <th className="py-1.5 px-3 text-right">Sharpe</th>
                      <th className="py-1.5 px-3 text-right">Max DD</th>
                      <th className="py-1.5 px-3 text-right">Net PnL</th>
                      <th className="py-1.5 px-3 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--dc-border)]">
                    {optimizerResults.slice(0, 12).map((cand, idx) => (
                      <tr key={cand.id} className="hover:bg-slate-800/40">
                        <td className="py-1.5 px-3 text-slate-400">#{idx + 1}</td>
                        <td className="py-1.5 px-3 text-slate-200">
                          {cand.slTicksUsed}t / {cand.tpTicksUsed}t
                        </td>
                        <td className="py-1.5 px-3 text-sky-300">
                          {cand.trailingStopTicks
                            ? `Trail ${cand.trailingStopTicks}t`
                            : cand.breakevenTriggerTicks
                              ? `BE @ ${cand.breakevenTriggerTicks}t`
                              : 'Fixed Bracket'}
                        </td>
                        <td className="py-1.5 px-3 text-right">{cand.totalTrades}</td>
                        <td className="py-1.5 px-3 text-right">{cand.winRatePct}%</td>
                        <td className="py-1.5 px-3 text-right">{cand.profitFactor}</td>
                        <td className="py-1.5 px-3 text-right text-sky-400 font-semibold">{cand.sharpeRatio}</td>
                        <td className="py-1.5 px-3 text-right text-amber-400">-{cand.maxDrawdownPct}%</td>
                        <td className={`py-1.5 px-3 text-right font-semibold ${cand.netPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                          {fmtSignedDollars(cand.netPnl)}
                        </td>
                        <td className="py-1.5 px-3 text-right">
                          <button
                            type="button"
                            onClick={() => applyOptimizerCandidate(cand)}
                            className="px-2 py-0.5 rounded bg-sky-600 hover:bg-sky-500 text-white text-[11px] font-sans font-semibold"
                          >
                            Apply
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {session && session.candles.length > 0 && (
            <>
              {(autoOverlay.greek?.mode === 'cboe_vol_only' || autoOverlay.greek?.mode === 'cboe_vol_bsm') && (
                <div className="flex items-center justify-between px-3 py-1.5 rounded border border-amber-500/40 bg-amber-500/10 text-[11px] font-mono text-amber-300">
                  <span>CBOE VOLATILITY ONLY — No free public historical option OI chain archived for this date (zones left blank, zero fake OI)</span>
                  <span className="px-1.5 py-0.5 rounded bg-amber-500/20 font-semibold">CBOE VOL ONLY</span>
                </div>
              )}
              {autoOverlay.greek?.mode === 'eod_archive' && (
                <div className="flex items-center justify-between px-3 py-1.5 rounded border border-emerald-500/40 bg-emerald-500/10 text-[11px] font-mono text-emerald-300">
                  <span>EOD OPTION ARCHIVE — Historical GEX/DEX reconstructed directly from archived public option chain open interest</span>
                  <span className="px-1.5 py-0.5 rounded bg-emerald-500/20 font-semibold">REAL EOD OI</span>
                </div>
              )}
              <div className="flex items-center justify-end mb-2">
                <button
                  type="button"
                  onClick={() => setShowFootprint((v) => !v)}
                  title="Toggle Footprint clusters inside candles (off shows OHLC candlesticks only)"
                  className={`px-2.5 py-1 rounded border text-[11px] font-medium whitespace-nowrap ${
                    showFootprint
                      ? 'bg-sky-600/90 text-white border-sky-500'
                      : 'dc-subpanel border-[var(--dc-border)] text-slate-300 hover:text-white'
                  }`}
                >
                  {showFootprint ? 'Footprint: On' : 'Footprint: Off (OHLC)'}
                </button>
              </div>
              <OrderflowFootprintChart
                symbol={`${symbol} AUTO BACKTEST`}
                candles={session.candles}
                timeframe={timeframe}
                bucketStep={bucketStep}
                candleLimit={candleLimit}
                endTs={session.candles[session.candles.length - 1].t}
                lastUpdatedMs={session.candles[session.candles.length - 1].t}
                autoRefresh={false}
                showFootprint={showFootprint}
                onShowFootprintChange={setShowFootprint}
                historyBarsCount={session.candles.length}
                liveTicksCount={0}
                localCachedCount={session.candles.length}
                historySource={session.history_source}
                gexLevels={autoOverlay.overlay.gexLevels}
                gexKeyLevels={autoOverlay.overlay.gexKeyLevels}
                depthFrames={sessionDepthFrames}
                externalGexZoneFrames={session.intraday_gex_frames}
                liveSpot={session.candles[session.candles.length - 1].c}
                callWallNq={autoOverlay.greek?.call_wall_nq ?? null}
                putWallNq={autoOverlay.greek?.put_wall_nq ?? null}
                gammaFlipNq={autoOverlay.greek?.gamma_flip_nq ?? null}
                netGex={autoOverlay.greek?.net_gex ?? null}
                netDex={autoOverlay.greek?.net_dex ?? null}
                tradeMarkers={autoMarkers}
                overlaySeries={
                  activeRun?.mode === 'auto_pinescript' && activeRun?.symbol === symbol
                    ? activeRun.indicatorSeries
                    : undefined
                }
                cloudDrawings={cloudDrawingsBySym?.[symbol]}
                cloudFixedVp={cloudFixedVpBySym?.[symbol] ?? null}
                onCloudChartStateChange={handleSymbolCloudChartStateChange}
                cloudPrefs={cloudPrefs}
                onCloudPrefsChange={onCloudPrefsChange}
                timezone={timezone}
                onTimezoneChange={onTimezoneChange}
                onBarClick={(bar) => {
                  const found = autoDebugBars.reduce<SignalDebugBar | null>((best, cur) => {
                    if (!best) return cur;
                    return Math.abs(cur.t - bar.t) < Math.abs(best.t - bar.t) ? cur : best;
                  }, null);
                  if (found) setInspectedBarDebug(found);
                }}
                onMarkerClick={(m) => {
                  if (m.tradeId) setInspectedAutoTradeId(m.tradeId);
                  const found = autoDebugBars.reduce<SignalDebugBar | null>((best, cur) => {
                    if (!best) return cur;
                    return Math.abs(cur.t - m.time) < Math.abs(best.t - m.time) ? cur : best;
                  }, null);
                  if (found) setInspectedBarDebug(found);
                }}
                onTimeframeChange={(tf) => void handleTimeframeChange(tf)}
                onBucketStepChange={(step) => setBucketStep(step)}
                onCandleLimitChange={(lim) => setCandleLimit(lim)}
                onEndTsChange={() => {}}
              />

              {/* #82 Visual Strategy Signal Debugger */}
              {inspectedBarDebug && (
                <div className="dc-panel p-4 space-y-2.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--dc-border)] pb-2">
                    <div className="flex items-center gap-2 font-mono">
                      <span className="font-semibold text-sky-400">Visual Signal Debugger</span>
                      <span className="text-slate-400">{formatZoneStamp(inspectedBarDebug.t, timezone)}</span>
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${
                          inspectedBarDebug.fired === 'LONG'
                            ? 'bg-emerald-500/20 text-emerald-300'
                            : inspectedBarDebug.fired === 'SHORT'
                              ? 'bg-rose-500/20 text-rose-300'
                              : 'bg-slate-800 text-slate-300'
                        }`}
                      >
                        SIGNAL: {inspectedBarDebug.fired}
                      </span>
                    </div>
                    <div className="flex items-center gap-3 text-[11px] font-mono text-slate-300">
                      <span>C {inspectedBarDebug.close.toFixed(2)}</span>
                      <span>VWAP {inspectedBarDebug.vwap.toFixed(2)}</span>
                      <span>Δ {inspectedBarDebug.delta}</span>
                      <span>RSI {inspectedBarDebug.rsi14}</span>
                      <button
                        type="button"
                        onClick={() => setInspectedBarDebug(null)}
                        className="text-slate-400 hover:text-white font-sans"
                      >
                        ×
                      </button>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3 font-mono text-[11px]">
                    <div className="dc-subpanel p-2.5 space-y-1">
                      <div className="text-[10px] font-sans uppercase tracking-wider text-sky-400 font-semibold">
                        Long Rule Conditions
                      </div>
                      {inspectedBarDebug.longChecks.length === 0 ? (
                        <div className="text-slate-500">No long conditions defined.</div>
                      ) : (
                        inspectedBarDebug.longChecks.map((ck, idx) => (
                          <div key={idx} className="flex items-center justify-between gap-2">
                            <span className="text-slate-200 truncate">{ck.expr}</span>
                            <span className={ck.passed ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                              {ck.passed ? 'PASS' : 'FAIL'}
                            </span>
                          </div>
                        ))
                      )}
                    </div>
                    <div className="dc-subpanel p-2.5 space-y-1">
                      <div className="text-[10px] font-sans uppercase tracking-wider text-rose-400 font-semibold">
                        Short Rule Conditions
                      </div>
                      {inspectedBarDebug.shortChecks.length === 0 ? (
                        <div className="text-slate-500">No short conditions defined.</div>
                      ) : (
                        inspectedBarDebug.shortChecks.map((ck, idx) => (
                          <div key={idx} className="flex items-center justify-between gap-2">
                            <span className="text-slate-200 truncate">{ck.expr}</span>
                            <span className={ck.passed ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                              {ck.passed ? 'PASS' : 'FAIL'}
                            </span>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                </div>
              )}

              {/* Part 3.4: Live Chart Rule & Orderflow Telemetry Inspector (when clicking any marker) */}
              {inspectedAutoTradeId && activeRun && (() => {
                const tr = activeRun.trades.find((t) => t.id === inspectedAutoTradeId);
                if (!tr) return null;
                const ec = tr.entryContext;
                return (
                  <div className="dc-panel p-4 space-y-2.5 text-xs">
                    <div className="flex items-center justify-between border-b border-[var(--dc-border)] pb-2">
                      <div className="flex items-center gap-2 font-mono">
                        <span className={tr.side === 'LONG' ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                          {tr.side} ×{tr.qty} @ {tr.entryPrice.toFixed(2)} → {tr.exitPrice.toFixed(2)} ({tr.reason})
                        </span>
                        <span className={tr.pnlDollars >= 0 ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                          {fmtSignedDollars(tr.pnlDollars)}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => setInspectedAutoTradeId(null)}
                        className="text-slate-400 hover:text-white"
                      >
                        Close Inspector ×
                      </button>
                    </div>
                    {ec ? (
                      <div className="grid grid-cols-2 sm:grid-cols-6 gap-2 font-mono tabular-nums text-[11px]">
                        <div className="dc-subpanel p-2">
                          <div className="text-[10px] text-slate-400">VP POC / VA</div>
                          <div className="text-slate-100">{ec.poc ?? '—'}</div>
                          <div className="text-[10px] text-slate-400">{ec.val ?? '—'}–{ec.vah ?? '—'}</div>
                        </div>
                        <div className="dc-subpanel p-2">
                          <div className="text-[10px] text-slate-400">VWAP / EMA9·21</div>
                          <div className="text-sky-300">{ec.vwap ?? '—'}</div>
                          <div className="text-[10px] text-slate-400">{ec.ema9 ?? '—'} / {ec.ema21 ?? '—'}</div>
                        </div>
                        <div className="dc-subpanel p-2">
                          <div className="text-[10px] text-slate-400">Delta / CVD</div>
                          <div className={(ec.delta ?? 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                            {ec.delta ?? '—'}
                          </div>
                          <div className="text-[10px] text-slate-400">CVD {ec.cvd ?? '—'}</div>
                        </div>
                        <div className="dc-subpanel p-2">
                          <div className="text-[10px] text-slate-400">RSI(14) / MAE·MFE</div>
                          <div className="text-slate-100">RSI {ec.rsi14 ?? '—'}</div>
                          <div className="text-[10px] text-slate-400">-{tr.maePoints ?? 0} / +{tr.mfePoints ?? 0} pts</div>
                        </div>
                        <div className="dc-subpanel p-2">
                          <div className="text-[10px] text-slate-400">GEX Walls / Flip</div>
                          <div className="text-amber-300">{ec.callWall ?? '—'} / {ec.putWall ?? '—'}</div>
                          <div className="text-[10px] text-slate-400">Flip {ec.gammaFlip ?? '—'}</div>
                        </div>
                        <div className="dc-subpanel p-2">
                          <div className="text-[10px] text-slate-400">Fired Rules</div>
                          <div className="text-sky-300 truncate" title={(ec.firedRules || []).join(' & ')}>
                            {(ec.firedRules || []).join(' & ') || '—'}
                          </div>
                        </div>
                      </div>
                    ) : (
                      <p className="text-[11px] text-slate-400">No telemetry snapshot captured on this legacy trade.</p>
                    )}
                  </div>
                );
              })()}
            </>
          )}
        </div>
      )}

      {/* ==================== 4. CLEAN RESULTS LEDGER & PERFORMANCE METRICS ==================== */}
      {subTab === 'results' && (
        <div className="space-y-4">
          {!activeRun ? (
            <div className="dc-panel p-10 text-center space-y-3">
              <BarChart3 className="w-8 h-8 text-sky-400 mx-auto" />
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">No Backtest Runs Saved Yet</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                Execute trades in the Manual Backtester or run PineScript v5 code in PineScript Auto Backtest to analyze full performance metrics.
              </p>
            </div>
          ) : (
            <>
              {/* Run Selector Header + Export/Import + Analyze with AI */}
              <div className="dc-panel p-4 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-3">
                  <select
                    value={activeRun.id}
                    onChange={(e) => setActiveRunId(e.target.value)}
                    className="px-3 py-1.5 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0d1118] text-xs font-mono text-slate-900 dark:text-slate-100"
                  >
                    {runs.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name} ({r.totalTrades} trades · {fmtSignedDollars(r.netPnl)})
                      </option>
                    ))}
                  </select>
                  <span className="text-[11px] font-mono text-slate-400">
                    {activeRun.symbol} · {activeRun.timeframe} · {activeRun.startDate} → {activeRun.endDate}
                    {activeRun.htfTimeframe && activeRun.htfTimeframe !== 'none' ? ` · HTF ${activeRun.htfTimeframe}` : ''}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={aiReviewLoading || !activeRun.trades.length}
                    onClick={() => void handleAnalyzeTradesWithAi()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-violet-600 hover:bg-violet-500 disabled:opacity-40 text-white text-xs font-semibold"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>{aiReviewLoading ? 'Analyzing Trades...' : activeRun.aiReview ? 'Re-Analyze with AI' : 'Analyze Trades with AI'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => exportCsv(activeRun)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-[var(--dc-border)] dc-subpanel text-xs font-medium text-slate-200 hover:text-sky-400"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>CSV</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => exportRunJson(activeRun)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-[var(--dc-border)] dc-subpanel text-xs font-medium text-slate-200 hover:text-sky-400"
                  >
                    <FileJson className="w-3.5 h-3.5" />
                    <span>JSON</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => exportPrintableHtmlReport(activeRun)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-[var(--dc-border)] dc-subpanel text-xs font-medium text-slate-200 hover:text-sky-400"
                  >
                    <Printer className="w-3.5 h-3.5" />
                    <span>Report</span>
                  </button>
                  <input
                    ref={importJsonRef}
                    type="file"
                    accept=".json,application/json"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void handleImportRunJson(f);
                      e.target.value = '';
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => importJsonRef.current?.click()}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-[var(--dc-border)] dc-subpanel text-xs font-medium text-slate-200 hover:text-sky-400"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>Import</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => deleteRunFromMemory(activeRun.id)}
                    className="px-2.5 py-1.5 rounded border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 text-xs font-medium"
                  >
                    Delete
                  </button>
                  <button
                    type="button"
                    onClick={() => setSubTab('monte_carlo')}
                    className="px-3 py-1.5 rounded bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold"
                  >
                    Monte Carlo →
                  </button>
                </div>
              </div>

              {aiReviewError && (
                <div className="border border-rose-500/40 bg-rose-500/10 rounded-lg px-4 py-2.5 text-xs text-rose-400 flex flex-wrap items-center justify-between gap-3">
                  <span>AI Trade Review error: {aiReviewError}</span>
                  {(aiNeedsKeyAlert || (aiProvidersStatus && !aiProvidersStatus.anyConfigured)) && onOpenAiSettings && (
                    <button
                      type="button"
                      onClick={onOpenAiSettings}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold whitespace-nowrap shrink-0"
                    >
                      <Settings className="w-3 h-3" />
                      <span>Go to Settings → AI Providers</span>
                    </button>
                  )}
                </div>
              )}

              {/* Primary Requested Metrics Grid */}
              <div className="dc-panel overflow-hidden">
                <div className="px-4 py-2.5 border-b border-[var(--dc-border)] flex items-center justify-between">
                  <h3 className="text-xs font-semibold text-slate-200 uppercase tracking-wider">
                    Strategy Performance &amp; Risk Breakdown
                  </h3>
                  <span className="text-[11px] font-mono text-slate-400">
                    Initial ${activeRun.initialCapital.toLocaleString()} → Final ${activeRun.finalEquity.toLocaleString()}
                  </span>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 divide-y sm:divide-y-0 sm:divide-x divide-[var(--dc-border)]">
                  {[
                    {
                      label: 'Total PnL',
                      val: fmtSignedDollars(activeRun.netPnl),
                      sub: `${activeRun.returnPct >= 0 ? '+' : ''}${activeRun.returnPct}% return`,
                      tone: activeRun.netPnl >= 0 ? 'text-emerald-400' : 'text-rose-400',
                    },
                    {
                      label: 'Total Trades',
                      val: `${activeRun.totalTrades}`,
                      sub: `${activeRun.avgTradesPerMonth} trades / month`,
                      tone: 'text-slate-100',
                    },
                    {
                      label: 'Avg PnL / Trade',
                      val: fmtSignedDollars(activeRun.avgPnlPerTrade),
                      sub: `Win ${fmtSignedDollars(activeRun.avgWin)} · Loss -$${activeRun.avgLoss.toFixed(0)}`,
                      tone: activeRun.avgPnlPerTrade >= 0 ? 'text-emerald-400' : 'text-rose-400',
                    },
                    {
                      label: 'Avg Size & Tick Brackets',
                      val: `${activeRun.avgTradeSize} lot${activeRun.avgTradeSize === 1 ? '' : 's'}`,
                      sub: `TP ${activeRun.avgTpTicks ?? '—'}t · SL ${activeRun.avgSlTicks ?? '—'}t`,
                      tone: 'text-sky-400',
                    },
                    {
                      label: 'R:R Ratio',
                      val: activeRun.rewardRiskRatio !== null ? `${activeRun.rewardRiskRatio} : 1` : '—',
                      sub: `Realized Payoff ${activeRun.realizedPayoffRatio ?? '—'} : 1`,
                      tone: (activeRun.rewardRiskRatio ?? 0) >= 1.5 ? 'text-emerald-400' : 'text-amber-300',
                    },
                    {
                      label: 'Sharpe & Risk',
                      val: `${activeRun.sharpeRatio}`,
                      sub: `Win ${activeRun.winRatePct}% · PF ${activeRun.profitFactor} · DD -${activeRun.maxDrawdownPct}%`,
                      tone: activeRun.sharpeRatio >= 1 ? 'text-emerald-400' : 'text-slate-100',
                    },
                  ].map((k) => (
                    <div key={k.label} className="px-4 py-3 min-w-0">
                      <div className="text-[11px] text-slate-400 truncate">{k.label}</div>
                      <div className={`text-base font-semibold font-mono tabular-nums mt-0.5 truncate ${k.tone}`}>
                        {k.val}
                      </div>
                      <div className="text-[10.5px] font-mono tabular-nums text-slate-400 mt-0.5 truncate">
                        {k.sub}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* AI Execution Coach & Trade-by-Trade Review Panel */}
              {activeRun.aiReview && (
                <section className="dc-panel p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--dc-border)] pb-2.5">
                    <div className="flex items-center gap-2">
                      <Sparkles className="w-4 h-4 text-violet-400" />
                      <h4 className="text-xs font-semibold text-slate-100 uppercase tracking-wider">
                        AI Session Review &amp; Execution Coach
                      </h4>
                    </div>
                    <div className="flex items-center gap-2 text-[11px] font-mono">
                      <span className="text-emerald-400">
                        GOOD: {activeRun.aiReview.tradeReviews.filter((r) => r.verdict === 'GOOD').length}
                      </span>
                      <span className="text-amber-400">
                        MIXED: {activeRun.aiReview.tradeReviews.filter((r) => r.verdict === 'MIXED').length}
                      </span>
                      <span className="text-rose-400">
                        MISTAKE: {activeRun.aiReview.tradeReviews.filter((r) => r.verdict === 'MISTAKE').length}
                      </span>
                    </div>
                  </div>

                  <p className="text-xs text-slate-200 leading-relaxed">{activeRun.aiReview.overallSummary}</p>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                    <div className="dc-subpanel p-3 space-y-1.5">
                      <div className="font-semibold text-emerald-400 text-[11px] uppercase tracking-wider">
                        What You Did Right
                      </div>
                      <ul className="space-y-1 text-slate-300 list-disc list-inside">
                        {activeRun.aiReview.strengths.map((s, idx) => (
                          <li key={idx}>{s}</li>
                        ))}
                      </ul>
                    </div>
                    <div className="dc-subpanel p-3 space-y-1.5">
                      <div className="font-semibold text-rose-400 text-[11px] uppercase tracking-wider">
                        Mistakes &amp; Leaks to Fix
                      </div>
                      <ul className="space-y-1 text-slate-300 list-disc list-inside">
                        {activeRun.aiReview.mistakesToFix.map((m, idx) => (
                          <li key={idx}>{m}</li>
                        ))}
                      </ul>
                    </div>
                  </div>
                </section>
              )}

              {/* Secondary Deep Risk Strip (includes MAE/MFE & Stress Cost) */}
              {(() => {
                const nT = Math.max(activeRun.trades.length, 1);
                const avgMae = activeRun.trades.reduce((s, t) => s + (t.maePoints ?? 0), 0) / nT;
                const avgMfe = activeRun.trades.reduce((s, t) => s + (t.mfePoints ?? 0), 0) / nT;
                const totalComm = activeRun.trades.reduce((s, t) => s + (t.commissionPaid ?? 0), 0);
                return (
                  <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 text-xs font-mono tabular-nums">
                    <div className="dc-panel px-4 py-2.5">
                      <div className="text-[10.5px] font-sans text-slate-400">Sortino Ratio</div>
                      <div className="text-sm font-semibold text-slate-100 mt-0.5">{activeRun.sortinoRatio}</div>
                    </div>
                    <div className="dc-panel px-4 py-2.5">
                      <div className="text-[10.5px] font-sans text-slate-400">Gross Profit / Loss</div>
                      <div className="text-sm font-semibold mt-0.5">
                        <span className="text-emerald-400">+${activeRun.grossProfit.toLocaleString()}</span>
                        {' / '}
                        <span className="text-rose-400">-${activeRun.grossLoss.toLocaleString()}</span>
                      </div>
                    </div>
                    <div className="dc-panel px-4 py-2.5">
                      <div className="text-[10.5px] font-sans text-slate-400">Avg MAE / MFE (pts)</div>
                      <div className="text-sm font-semibold mt-0.5">
                        <span className="text-rose-400">-{avgMae.toFixed(2)}</span>
                        {' / '}
                        <span className="text-emerald-400">+{avgMfe.toFixed(2)}</span>
                      </div>
                    </div>
                    <div className="dc-panel px-4 py-2.5">
                      <div className="text-[10.5px] font-sans text-slate-400">Stress Fees Paid</div>
                      <div className="text-sm font-semibold text-amber-400 mt-0.5">-${totalComm.toFixed(2)}</div>
                    </div>
                    <div className="dc-panel px-4 py-2.5">
                      <div className="text-[10.5px] font-sans text-slate-400">Max Drawdown</div>
                      <div className="text-sm font-semibold text-rose-400 mt-0.5">-{activeRun.maxDrawdownPct}%</div>
                    </div>
                  </div>
                );
              })()}

              {/* Per-Backtest-Session Trade Journal & Setup Attribution (Isolated strictly to this run) */}
              <div className="dc-panel p-4 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h4 className="text-xs font-semibold text-slate-100">
                      Session Trade Journal Attribution — {activeRun.name}
                    </h4>
                    <p className="text-[11px] text-slate-400">
                      Isolated to this backtest session only (not combined across other runs). Tag setups &amp; notes in the table below.
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  {activeRunJournalStats.map((st) => (
                    <div
                      key={st.tag}
                      className="dc-subpanel px-3 py-1.5 rounded border border-[var(--dc-border)] text-[11px] font-mono tabular-nums flex items-center gap-2.5"
                    >
                      <span className="font-semibold text-sky-300">{st.tag}</span>
                      <span className="text-slate-400">{st.trades}T · {st.winRatePct}%</span>
                      <span className={st.netPnl >= 0 ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                        {fmtSignedDollars(st.netPnl)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>

              {/* Part 3.3: Side-by-Side Strategy Comparison & Combined Portfolio Curve */}
              {runs.length >= 2 && (
                <div className="dc-panel p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h4 className="text-xs font-semibold text-slate-100">
                        Side-by-Side Strategy Comparison &amp; Combined Portfolio ({compareRunIds.length}/4 selected)
                      </h4>
                      <p className="text-[11px] text-slate-400">
                        Select 2–4 saved runs to overlay normalized return curves and evaluate equal-weight combined edge.
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-2 text-[11px] font-mono">
                    {runs.slice(0, 8).map((r, rIdx) => {
                      const checked = compareRunIds.includes(r.id);
                      const colors = ['#38bdf8', '#10b981', '#f59e0b', '#a78bfa'];
                      const cColor = colors[compareRunIds.indexOf(r.id) % colors.length] || '#64748b';
                      return (
                        <label
                          key={r.id}
                          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded border cursor-pointer ${
                            checked
                              ? 'border-sky-500/60 bg-sky-500/10 text-slate-100'
                              : 'border-[var(--dc-border)] text-slate-400'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) => {
                              if (e.target.checked) {
                                setCompareRunIds((prev) => (prev.length < 4 ? [...prev, r.id] : prev));
                              } else {
                                setCompareRunIds((prev) => prev.filter((id) => id !== r.id));
                              }
                            }}
                            className="accent-sky-500"
                          />
                          {checked && (
                            <span
                              className="w-2 h-2 rounded-full inline-block"
                              style={{ background: cColor }}
                            />
                          )}
                          <span className="truncate max-w-[180px]">{r.name || `Run ${rIdx + 1}`}</span>
                        </label>
                      );
                    })}
                  </div>

                  {compareRunIds.length >= 2 && (() => {
                    const selected = compareRunIds
                      .map((id) => runs.find((r) => r.id === id))
                      .filter((r): r is BacktestRunResult => Boolean(r));
                    if (selected.length < 2) return null;
                    const colors = ['#38bdf8', '#10b981', '#f59e0b', '#a78bfa'];
                    const combTrades = selected.flatMap((r) => r.trades).sort((a, b) => a.exitTime - b.exitTime);
                    const combSummary = summarizeRunFromTrades({
                      id: 'combined_portfolio',
                      name: 'Combined Portfolio',
                      mode: 'auto_pinescript',
                      symbol: selected[0].symbol,
                      timeframe: selected[0].timeframe,
                      startDate: selected[0].startDate,
                      endDate: selected[0].endDate,
                      initialCapital: selected.reduce((s, r) => s + r.initialCapital, 0) / selected.length,
                      trades: combTrades.map((t) => ({ ...t, pnlDollars: t.pnlDollars / selected.length })),
                    });
                    const W = 940;
                    const H = 180;
                    const pad = 24;
                    const allRet = [
                      0,
                      ...selected.flatMap((r) =>
                        r.equityCurve.map((p) => ((p.equity - r.initialCapital) / Math.max(r.initialCapital, 1)) * 100),
                      ),
                      ...combSummary.equityCurve.map(
                        (p) => ((p.equity - combSummary.initialCapital) / Math.max(combSummary.initialCapital, 1)) * 100,
                      ),
                    ];
                    const minR = Math.min(...allRet);
                    const maxR = Math.max(...allRet, minR + 1);
                    const toY = (v: number) => H - pad - ((v - minR) / (maxR - minR)) * (H - pad * 2);
                    const toPath = (curve: BacktestRunResult['equityCurve'], cap: number) =>
                      curve
                        .map((p, idx) => {
                          const x = pad + (idx / Math.max(curve.length - 1, 1)) * (W - pad * 2);
                          const y = toY(((p.equity - cap) / Math.max(cap, 1)) * 100);
                          return `${idx === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
                        })
                        .join(' ');
                    return (
                      <div className="space-y-2.5 pt-2 border-t border-[var(--dc-border)]">
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs font-mono">
                          <div className="dc-subpanel p-2">
                            <div className="text-[10px] text-slate-400">Combined Equal-Wt PnL</div>
                            <div className={combSummary.netPnl >= 0 ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                              {fmtSignedDollars(combSummary.netPnl)} ({combSummary.returnPct}%)
                            </div>
                          </div>
                          <div className="dc-subpanel p-2">
                            <div className="text-[10px] text-slate-400">Combined Sharpe / PF</div>
                            <div className="text-sky-400 font-semibold">
                              {combSummary.sharpeRatio} / {combSummary.profitFactor}
                            </div>
                          </div>
                          <div className="dc-subpanel p-2">
                            <div className="text-[10px] text-slate-400">Combined Max DD</div>
                            <div className="text-amber-400 font-semibold">-{combSummary.maxDrawdownPct}%</div>
                          </div>
                          <div className="dc-subpanel p-2">
                            <div className="text-[10px] text-slate-400">Total Portfolio Trades</div>
                            <div className="text-slate-100 font-semibold">
                              {combSummary.totalTrades} · Win {combSummary.winRatePct}%
                            </div>
                          </div>
                        </div>
                        <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-44">
                          <line x1={pad} y1={toY(0)} x2={W - pad} y2={toY(0)} stroke="#475569" strokeDasharray="4 4" strokeWidth="1" />
                          {selected.map((r, i) => (
                            <path key={r.id} d={toPath(r.equityCurve, r.initialCapital)} fill="none" stroke={colors[i % colors.length]} strokeWidth="1.6" strokeOpacity="0.8" />
                          ))}
                          <path d={toPath(combSummary.equityCurve, combSummary.initialCapital)} fill="none" stroke="#ffffff" strokeWidth="2.4" />
                        </svg>
                      </div>
                    );
                  })()}
                </div>
              )}

              {/* Equity Curve SVG */}
              <div className="dc-panel p-4">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                    Equity Curve ({activeRun.equityCurve.length} steps)
                  </span>
                </div>
                {(() => {
                  const pts = activeRun.equityCurve;
                  const W = 960;
                  const H = 200;
                  const pad = 24;
                  const minE = Math.min(...pts.map((p) => p.equity));
                  const maxE = Math.max(...pts.map((p) => p.equity), minE + 1);
                  const toX = (i: number) => pad + (i / Math.max(pts.length - 1, 1)) * (W - pad * 2);
                  const toY = (v: number) => H - pad - ((v - minE) / (maxE - minE)) * (H - pad * 2);
                  const dPath = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${toX(i).toFixed(1)},${toY(p.equity).toFixed(1)}`).join(' ');
                  return (
                    <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-48">
                      <line x1={pad} y1={toY(activeRun.initialCapital)} x2={W - pad} y2={toY(activeRun.initialCapital)} stroke="#475569" strokeDasharray="4 4" strokeWidth="1" />
                      <path d={dPath} fill="none" stroke={activeRun.netPnl >= 0 ? '#10b981' : '#f43f5e'} strokeWidth="2.2" />
                    </svg>
                  );
                })()}
              </div>

              {/* #83 Session-Segmented Performance Table & #84 Slippage Stress Curve */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div className="dc-panel overflow-hidden">
                  <div className="px-4 py-2.5 border-b border-[var(--dc-border)] flex items-center justify-between">
                    <h4 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                      Session-Segmented Performance (ET)
                    </h4>
                    <span className="text-[11px] font-mono text-slate-400">{sessionSegmentedStats.length} windows</span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs text-left font-mono tabular-nums">
                      <thead className="bg-slate-100/80 dark:bg-[#151b26] text-slate-500 dark:text-slate-400 border-b border-[var(--dc-border)]">
                        <tr>
                          <th className="py-2 px-3">Session</th>
                          <th className="py-2 px-3 text-right">Trades</th>
                          <th className="py-2 px-3 text-right">Win %</th>
                          <th className="py-2 px-3 text-right">PF</th>
                          <th className="py-2 px-3 text-right">Net PnL</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--dc-border)]">
                        {sessionSegmentedStats.map((st) => (
                          <tr key={st.id} className="hover:bg-slate-800/30">
                            <td className="py-1.5 px-3 font-sans">
                              <div className="font-medium text-slate-200">{st.label}</div>
                              <div className="text-[10px] font-mono text-slate-400">{st.range}</div>
                            </td>
                            <td className="py-1.5 px-3 text-right">{st.count}</td>
                            <td className="py-1.5 px-3 text-right">{st.winRatePct}%</td>
                            <td className="py-1.5 px-3 text-right">{st.profitFactor}</td>
                            <td className={`py-1.5 px-3 text-right font-semibold ${st.netPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                              {fmtSignedDollars(st.netPnl)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div className="dc-panel p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h4 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                        Slippage &amp; Spread Stress Curve (0–8 Ticks)
                      </h4>
                      <p className="text-[11px] text-slate-400">
                        Evaluates net expectancy degradation under adverse execution fills.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={handleRunStressCurve}
                      className="px-3 py-1 rounded bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold"
                    >
                      Run Stress Sweep
                    </button>
                  </div>
                  {stressCurve && stressCurve.runId === activeRun.id ? (
                    <div className="overflow-x-auto border border-[var(--dc-border)] rounded">
                      <table className="w-full text-xs text-left font-mono tabular-nums">
                        <thead className="bg-[#151b26] text-slate-400 border-b border-[var(--dc-border)]">
                          <tr>
                            <th className="py-1.5 px-3">Slip (t/side)</th>
                            <th className="py-1.5 px-3 text-right">Win %</th>
                            <th className="py-1.5 px-3 text-right">PF</th>
                            <th className="py-1.5 px-3 text-right">Exp / Trade</th>
                            <th className="py-1.5 px-3 text-right">Net PnL</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--dc-border)]">
                          {stressCurve.rows.map((row) => (
                            <tr key={row.slippageTicks}>
                              <td className="py-1.5 px-3 text-sky-300 font-semibold">{row.slippageTicks}t</td>
                              <td className="py-1.5 px-3 text-right">{row.winRatePct}%</td>
                              <td className="py-1.5 px-3 text-right">{row.profitFactor}</td>
                              <td className={`py-1.5 px-3 text-right ${row.expectancyDollars >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                                {fmtSignedDollars(row.expectancyDollars)}
                              </td>
                              <td className={`py-1.5 px-3 text-right font-semibold ${row.netPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                                {fmtSignedDollars(row.netPnl)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <div className="text-[11px] text-slate-400 py-6 text-center border border-dashed border-[var(--dc-border)] rounded">
                      Click Run Stress Sweep to test strategy durability from 0 to 8 ticks slippage.
                    </div>
                  )}
                </div>
              </div>

              {/* Monthly P&L Calendar Heatmap, Time-of-Day Breakdown & Analytics Export */}
              <TradeAnalyticsPanel
                trades={activeRun.trades.map((t) => ({
                  id: t.id,
                  symbol: activeRun.symbol,
                  side: t.side,
                  qty: t.qty,
                  entryTime: t.entryTime,
                  exitTime: t.exitTime,
                  entryPrice: t.entryPrice,
                  exitPrice: t.exitPrice,
                  pnlDollars: t.pnlDollars,
                  pnlPoints: t.pnlPoints,
                  commission: t.commissionPaid,
                  reason: t.reason,
                  setupTag: t.setupTag,
                  note: t.note,
                }))}
                title={`${activeRun.name} — Trade Journal Analytics Calendar & Export`}
                timezone={timezone}
                exportFilenamePrefix={`backtest-${activeRun.symbol.toLowerCase()}`}
              />

              {/* Trade Execution, AI Verdict, Chart Replay & Per-Session Journal Ledger */}
              <div className="dc-panel overflow-hidden">
                <div className="px-4 py-2.5 border-b border-[var(--dc-border)] flex items-center justify-between">
                  <h4 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                    Trade Execution, AI Review &amp; Session Journal Ledger
                  </h4>
                  <span className="text-[11px] font-mono text-slate-400">{activeRun.trades.length} fills</span>
                </div>
                <div className="overflow-x-auto max-h-[520px] overflow-y-auto">
                  <table className="w-full text-xs text-left border-collapse font-mono tabular-nums">
                    <thead className="bg-slate-100/80 dark:bg-[#151b26] text-slate-500 dark:text-slate-400 border-b border-[var(--dc-border)] sticky top-0 z-10">
                      <tr>
                        <th className="py-2 px-3">Side / Size</th>
                        <th className="py-2 px-3">Entry {getTimezoneSuffix(timezone)}</th>
                        <th className="py-2 px-3">Exit {getTimezoneSuffix(timezone)}</th>
                        <th className="py-2 px-3 text-right">Entry</th>
                        <th className="py-2 px-3 text-right">Exit</th>
                        <th className="py-2 px-3 text-right">MAE / MFE</th>
                        <th className="py-2 px-3 text-right">PnL $</th>
                        <th className="py-2 px-3">Reason</th>
                        <th className="py-2 px-3">AI Review</th>
                        <th className="py-2 px-3">Setup Tag</th>
                        <th className="py-2 px-3">Note</th>
                        <th className="py-2 px-3 text-right">Replay</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200/60 dark:divide-slate-800/60">
                      {activeRun.trades.map((t) => {
                        const review: AiTradeReviewItem | undefined = activeRun.aiReview?.tradeReviews.find(
                          (r) => r.tradeId === t.id,
                        );
                        const isExpanded = expandedTradeReviewId === t.id;
                        return (
                          <Fragment key={t.id}>
                            <tr className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                              <td className={`py-1.5 px-3 font-semibold ${t.side === 'LONG' ? 'text-emerald-400' : 'text-rose-400'}`}>
                                {t.side} ×{t.qty}
                              </td>
                              <td className="py-1.5 px-3 text-slate-400">{formatZoneStamp(t.entryTime, timezone)}</td>
                              <td className="py-1.5 px-3 text-slate-400">{formatZoneStamp(t.exitTime, timezone)}</td>
                              <td className="py-1.5 px-3 text-right">{t.entryPrice.toFixed(2)}</td>
                              <td className="py-1.5 px-3 text-right">{t.exitPrice.toFixed(2)}</td>
                              <td className="py-1.5 px-3 text-right">
                                <span className="text-rose-400">-{(t.maePoints ?? 0).toFixed(1)}</span>
                                <span className="text-slate-500"> / </span>
                                <span className="text-emerald-400">+{(t.mfePoints ?? 0).toFixed(1)}</span>
                              </td>
                              <td className={`py-1.5 px-3 text-right font-semibold ${t.pnlDollars >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                                {fmtSignedDollars(t.pnlDollars)}
                              </td>
                              <td className="py-1.5 px-3 text-amber-400">{t.reason}</td>
                              <td className="py-1.5 px-3">
                                {review ? (
                                  <button
                                    type="button"
                                    onClick={() => setExpandedTradeReviewId(isExpanded ? null : t.id)}
                                    className={`px-1.5 py-0.5 rounded text-[10px] font-semibold border ${
                                      review.verdict === 'GOOD'
                                        ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                                        : review.verdict === 'MISTAKE'
                                          ? 'border-rose-500/40 bg-rose-500/10 text-rose-300'
                                          : 'border-amber-500/40 bg-amber-500/10 text-amber-300'
                                    }`}
                                  >
                                    {review.verdict} {isExpanded ? '▴' : '▾'}
                                  </button>
                                ) : (
                                  <span className="text-slate-500">—</span>
                                )}
                              </td>
                              <td className="py-1.5 px-3 font-sans">
                                <select
                                  value={t.setupTag || 'Untagged'}
                                  onChange={(e) => updateTradeJournalInActiveRun(t.id, { setupTag: e.target.value })}
                                  className="px-1.5 py-0.5 rounded border border-[var(--dc-border)] bg-[#0d1118] text-[11px] text-sky-300"
                                >
                                  {SETUP_TAGS.map((tg) => (
                                    <option key={tg} value={tg}>
                                      {tg}
                                    </option>
                                  ))}
                                </select>
                              </td>
                              <td className="py-1.5 px-3 font-sans">
                                <input
                                  type="text"
                                  value={t.note || ''}
                                  placeholder="Note..."
                                  onChange={(e) => updateTradeJournalInActiveRun(t.id, { note: e.target.value })}
                                  className="w-28 px-1.5 py-0.5 rounded border border-[var(--dc-border)] bg-[#0d1118] text-[11px] text-slate-200 focus:outline-none focus:border-sky-500"
                                />
                              </td>
                              <td className="py-1.5 px-3 text-right">
                                <button
                                  type="button"
                                  onClick={() => void openTradeReplayModal(t, activeRun)}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-sky-500/40 bg-sky-500/10 hover:bg-sky-500/20 text-sky-300 text-[10.5px] font-sans"
                                >
                                  <Eye className="w-3 h-3" />
                                  <span>Chart</span>
                                </button>
                              </td>
                            </tr>
                            {isExpanded && review && (
                              <tr key={`${t.id}_rev`} className="bg-[#0e1420]/90 font-sans">
                                <td colSpan={12} className="px-4 py-2.5 text-xs border-b border-[var(--dc-border)]">
                                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                                    <div>
                                      <span className="text-[10px] uppercase tracking-wider text-emerald-400 font-semibold">Right: </span>
                                      <span className="text-slate-200">{review.whatYouDidRight}</span>
                                    </div>
                                    <div>
                                      <span className="text-[10px] uppercase tracking-wider text-rose-400 font-semibold">Wrong: </span>
                                      <span className="text-slate-200">{review.whatWentWrong}</span>
                                    </div>
                                    <div>
                                      <span className="text-[10px] uppercase tracking-wider text-sky-400 font-semibold">Fix: </span>
                                      <span className="text-slate-200">{review.fix}</span>
                                    </div>
                                  </div>
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Part 4.2: Interactive Trade Chart Replay Modal */}
              {replayModalState && (
                <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
                  <div className="dc-panel w-full max-w-5xl max-h-[92vh] overflow-y-auto p-4 space-y-3 bg-[#0c1018]">
                    <div className="flex items-center justify-between border-b border-[var(--dc-border)] pb-2.5">
                      <div className="flex items-center gap-3 text-xs font-mono">
                        <span
                          className={
                            replayModalState.trade.side === 'LONG' ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'
                          }
                        >
                          {replayModalState.trade.side} ×{replayModalState.trade.qty} · {replayModalState.run.symbol} ({replayModalState.run.timeframe})
                        </span>
                        <span className="text-slate-300">
                          {replayModalState.trade.entryPrice.toFixed(2)} → {replayModalState.trade.exitPrice.toFixed(2)} ({replayModalState.trade.reason})
                        </span>
                        <span className={replayModalState.trade.pnlDollars >= 0 ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                          {fmtSignedDollars(replayModalState.trade.pnlDollars)}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => setReplayModalState(null)}
                        className="p-1 rounded border border-[var(--dc-border)] text-slate-300 hover:text-white"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>

                    {replayModalState.loading && (
                      <div className="p-8 text-center text-xs font-mono text-sky-400">
                        Loading historical orderflow bars for trade window...
                      </div>
                    )}
                    {replayModalState.error && (
                      <div className="p-4 border border-rose-500/40 bg-rose-500/10 text-xs text-rose-300 rounded">
                        {replayModalState.error}
                      </div>
                    )}
                    {!replayModalState.loading && !replayModalState.error && replayModalState.candles.length > 0 && (() => {
                      const tr = replayModalState.trade;
                      const allC = replayModalState.candles;
                      let sIdx = allC.findIndex((c) => c.t >= tr.entryTime);
                      if (sIdx < 0) sIdx = 0;
                      let eIdx = allC.findIndex((c) => c.t >= tr.exitTime);
                      if (eIdx < 0) eIdx = allC.length - 1;
                      const sliced = allC.slice(Math.max(0, sIdx - 14), Math.min(allC.length, eIdx + 10));
                      const tsTick = getTickSize(replayModalState.run.symbol);
                      const slDist = (tr.slTicks ?? 20) * tsTick;
                      const tpDist = (tr.tpTicks ?? 40) * tsTick;
                      const zone: ChartPositionZone = {
                        id: `rev_${tr.id}`,
                        side: tr.side,
                        entryPrice: tr.entryPrice,
                        entryTime: tr.entryTime,
                        tpPrice: tr.side === 'LONG' ? tr.entryPrice + tpDist : tr.entryPrice - tpDist,
                        slPrice: tr.side === 'LONG' ? tr.entryPrice - slDist : tr.entryPrice + slDist,
                        qty: tr.qty,
                        pointMultiplier: replayModalState.run.symbol.startsWith('NQ')
                          ? 20
                          : replayModalState.run.symbol.startsWith('ES')
                            ? 50
                            : replayModalState.run.symbol.startsWith('GC')
                              ? 100
                              : 1,
                        unrealizedDollars: tr.pnlDollars,
                      };
                      const gk = resolveGreekProfileAtTimestamp(
                        tr.entryTime,
                        replayModalState.greeks,
                        session?.symbol === replayModalState.run.symbol ? session.intraday_gex_frames : undefined,
                      );
                      const modalOverlay = buildHistoricalGexOverlay(gk);
                      return (
                        <OrderflowFootprintChart
                          symbol={`${replayModalState.run.symbol} REVIEW`}
                          candles={sliced}
                          timeframe={replayModalState.run.timeframe}
                          bucketStep={bucketStep}
                          candleLimit={Math.min(36, Math.max(16, sliced.length))}
                          endTs={sliced[sliced.length - 1].t}
                          lastUpdatedMs={sliced[sliced.length - 1].t}
                          autoRefresh={false}
                          showFootprint={showFootprint}
                          onShowFootprintChange={setShowFootprint}
                          historyBarsCount={sliced.length}
                          liveTicksCount={0}
                          localCachedCount={sliced.length}
                          historySource={`Trade Replay Review (${tr.reason})`}
                          gexLevels={modalOverlay.gexLevels}
                          gexKeyLevels={modalOverlay.gexKeyLevels}
                          liveSpot={tr.exitPrice}
                          callWallNq={gk?.call_wall_nq ?? null}
                          putWallNq={gk?.put_wall_nq ?? null}
                          gammaFlipNq={gk?.gamma_flip_nq ?? null}
                          netGex={gk?.net_gex ?? null}
                          netDex={gk?.net_dex ?? null}
                          tradeMarkers={[
                            {
                              time: tr.entryTime,
                              price: tr.entryPrice,
                              side: tr.side === 'LONG' ? 'BUY' : 'SELL',
                              label: tr.side === 'LONG' ? 'ENTRY L' : 'ENTRY S',
                            },
                            {
                              time: tr.exitTime,
                              price: tr.exitPrice,
                              side: 'EXIT',
                              label: tr.reason,
                            },
                          ]}
                          positionZones={[zone]}
                          timezone={timezone}
                          onTimezoneChange={onTimezoneChange}
                          onTimeframeChange={() => {}}
                          onBucketStepChange={() => {}}
                          onCandleLimitChange={() => {}}
                          onEndTsChange={() => {}}
                        />
                      );
                    })()}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* ==================== 5. 10,000-RUN WEBWORKER MONTE CARLO SIMULATOR ==================== */}
      {subTab === 'monte_carlo' && (
        <div className="space-y-4">
          {!activeRun || !activeRun.trades.length ? (
            <div className="dc-panel p-10 text-center space-y-2">
              <ShieldAlert className="w-8 h-8 text-amber-400 mx-auto" />
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Monte Carlo Needs Completed Trades</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Complete at least 1 trade in Manual Backtester or PineScript Auto Backtest first.
              </p>
            </div>
          ) : !monteCarlo ? (
            <div className="dc-panel p-10 text-center space-y-2 text-xs font-mono text-sky-400">
              Running {mcIterations.toLocaleString()} bootstrap simulations off-thread in WebWorker...
            </div>
          ) : (
            <>
              <div className="dc-panel px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="flex items-center gap-3">
                  <Activity className="w-4 h-4 text-sky-400" />
                  <span className="font-semibold text-slate-900 dark:text-slate-100">
                    Off-Thread WebWorker Monte Carlo · {activeRun.name}
                  </span>
                  {mcComputing && <span className="text-[11px] font-mono text-sky-400">Computing...</span>}
                </div>
                <div className="flex flex-wrap items-center gap-3 font-mono">
                  <label className="flex items-center gap-1.5">
                    <span className="text-slate-400">Paths:</span>
                    <select
                      value={mcIterations}
                      onChange={(e) => setMcIterations(Number(e.target.value) as 1000 | 2000 | 5000 | 10000)}
                      className="px-2 py-1 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0d1118]"
                    >
                      <option value={1000}>1,000</option>
                      <option value={2000}>2,000</option>
                      <option value={5000}>5,000</option>
                      <option value={10000}>10,000</option>
                    </select>
                  </label>
                  <label className="flex items-center gap-1.5">
                    <span className="text-slate-400">Ruin Floor:</span>
                    <select
                      value={mcRuinFloorPct}
                      onChange={(e) => setMcRuinFloorPct(Number(e.target.value) as 20 | 25 | 35 | 50)}
                      className="px-2 py-1 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0d1118]"
                    >
                      <option value={20}>-20% DD</option>
                      <option value={25}>-25% DD</option>
                      <option value={35}>-35% DD</option>
                      <option value={50}>-50% DD</option>
                    </select>
                  </label>
                </div>
              </div>

              <div className="dc-panel grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 divide-y sm:divide-y-0 sm:divide-x divide-[var(--dc-border)] text-xs">
                {[
                  { label: 'Median (p50) Equity', val: `$${Math.round(monteCarlo.medianFinal).toLocaleString()}`, tone: 'text-sky-400' },
                  { label: '5th Pct (Stress)', val: `$${Math.round(monteCarlo.p5Final).toLocaleString()}`, tone: 'text-rose-400' },
                  { label: '95th Pct (Tail)', val: `$${Math.round(monteCarlo.p95Final).toLocaleString()}`, tone: 'text-emerald-400' },
                  { label: 'Prob. of Profit', val: `${monteCarlo.profitProbPct}%`, tone: 'text-emerald-400' },
                  { label: 'Risk of Ruin', val: `${monteCarlo.ruinProbPct}%`, tone: monteCarlo.ruinProbPct > 5 ? 'text-rose-400' : 'text-emerald-400' },
                  {
                    label: 'Median / p95 Max DD',
                    val: `-$${Math.round(monteCarlo.maxDrawdownP50).toLocaleString()} / -$${Math.round(monteCarlo.maxDrawdownP95).toLocaleString()}`,
                    tone: 'text-amber-400',
                  },
                ].map((m) => (
                  <div key={m.label} className="px-3.5 py-2.5">
                    <div className="text-[10.5px] text-slate-500 dark:text-slate-400">{m.label}</div>
                    <div className={`text-sm font-semibold font-mono tabular-nums mt-0.5 ${m.tone}`}>{m.val}</div>
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-[1.45fr_0.55fr] gap-4">
                <div className="dc-panel p-4">
                  <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 mb-2">
                    {monteCarlo.iterations.toLocaleString()}-Run Equity Fan Chart (p5 / p25 / p50 / p75 / p95 Bands)
                  </div>
                  {(() => {
                    const W = 820;
                    const H = 260;
                    const pad = 32;
                    const bands = monteCarlo.bands;
                    const allV = bands.flatMap((b) => [b.p5, b.p95]);
                    const minY = allV.length ? Math.min(...allV) : 0;
                    const maxY = allV.length ? Math.max(...allV, minY + 1) : 100;
                    const len = bands.length;
                    const toX = (i: number) => pad + (i / Math.max(len - 1, 1)) * (W - pad * 2);
                    const toY = (v: number) => H - pad - ((v - minY) / (maxY - minY)) * (H - pad * 2);
                    const linePath = (arr: number[]) =>
                      arr.map((v, i) => `${i === 0 ? 'M' : 'L'}${toX(i).toFixed(1)},${toY(v).toFixed(1)}`).join(' ');
                    const bandPath = (hi: number[], lo: number[]) => {
                      const top = hi.map((v, i) => `${i === 0 ? 'M' : 'L'}${toX(i).toFixed(1)},${toY(v).toFixed(1)}`).join(' ');
                      const bot = [...lo]
                        .reverse()
                        .map((v, idx) => {
                          const i = lo.length - 1 - idx;
                          return `L${toX(i).toFixed(1)},${toY(v).toFixed(1)}`;
                        })
                        .join(' ');
                      return `${top} ${bot} Z`;
                    };
                    const p5Arr = bands.map((b) => b.p5);
                    const p25Arr = bands.map((b) => b.p25);
                    const medArr = bands.map((b) => b.median);
                    const p75Arr = bands.map((b) => b.p75);
                    const p95Arr = bands.map((b) => b.p95);
                    return (
                      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-64">
                        <line x1={pad} y1={toY(monteCarlo.startEquity)} x2={W - pad} y2={toY(monteCarlo.startEquity)} stroke="#475569" strokeDasharray="4 4" strokeWidth="1" />
                        <path d={bandPath(p95Arr, p5Arr)} fill="rgba(56, 189, 248, 0.14)" />
                        <path d={bandPath(p75Arr, p25Arr)} fill="rgba(56, 189, 248, 0.24)" />
                        <path d={linePath(medArr)} fill="none" stroke="#38bdf8" strokeWidth="2.5" />
                        <path d={linePath(p5Arr)} fill="none" stroke="#f43f5e" strokeWidth="1.2" strokeDasharray="4 4" />
                        <path d={linePath(p95Arr)} fill="none" stroke="#10b981" strokeWidth="1.2" strokeDasharray="4 4" />
                      </svg>
                    );
                  })()}
                </div>

                <div className="dc-panel p-4 space-y-2">
                  <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">Final Equity Distribution</div>
                  <div className="space-y-1.5 max-h-60 overflow-y-auto pr-1">
                    {monteCarlo.histogram.map((b, idx) => {
                      const pct = (b.count / Math.max(monteCarlo.iterations, 1)) * 100;
                      const posBucket = b.max >= monteCarlo.startEquity;
                      return (
                        <div key={`${b.bucketLabel}_${idx}`} className="space-y-0.5 text-[11px] font-mono">
                          <div className="flex justify-between">
                            <span className="text-slate-400">{b.bucketLabel}</span>
                            <span className="text-slate-200">{pct.toFixed(1)}% ({b.count})</span>
                          </div>
                          <div className="h-1.5 rounded bg-slate-800 overflow-hidden">
                            <div
                              className={`h-full ${posBucket ? 'bg-sky-500' : 'bg-rose-500'}`}
                              style={{ width: `${Math.min(100, pct * 2.5)}%` }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {/* ==================== 6. WALK-FORWARD & GEX REGIME MATRIX ==================== */}
      {subTab === 'walk_forward' && (
        <div className="space-y-4">
          {!walkForward || !activeRun ? (
            <div className="dc-panel p-10 text-center space-y-2">
              <RotateCcw className="w-8 h-8 text-sky-400 mx-auto" />
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Walk-Forward &amp; GEX Matrix</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Execute a Manual or PineScript Auto Backtest to unlock rolling In-Sample / Out-of-Sample stability &amp; GEX positioning breakdown.
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <section className="dc-panel overflow-hidden">
                  <div className="px-4 py-3 border-b border-[var(--dc-border)]">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      4-Fold Rolling Walk-Forward Stability (IS vs OOS)
                    </h3>
                  </div>
                  <table className="w-full text-xs text-left font-mono tabular-nums">
                    <thead className="bg-slate-100/80 dark:bg-[#151b26] text-slate-500 dark:text-slate-400 border-b border-[var(--dc-border)]">
                      <tr>
                        <th className="py-2 px-4">Window</th>
                        <th className="py-2 px-4">Phase</th>
                        <th className="py-2 px-4 text-right">Trades</th>
                        <th className="py-2 px-4 text-right">Win %</th>
                        <th className="py-2 px-4 text-right">PF</th>
                        <th className="py-2 px-4 text-right">Net PnL</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--dc-border)]">
                      {walkForward.folds.map((f) => (
                        <tr key={f.fold}>
                          <td className="py-2 px-4 font-semibold">{f.fold}</td>
                          <td className={`py-2 px-4 ${f.phase === 'Out-of-Sample' ? 'text-amber-400' : 'text-sky-400'}`}>
                            {f.phase}
                          </td>
                          <td className="py-2 px-4 text-right">{f.trades}</td>
                          <td className="py-2 px-4 text-right">{f.winRatePct}%</td>
                          <td className="py-2 px-4 text-right">{f.profitFactor}</td>
                          <td className={`py-2 px-4 text-right font-semibold ${f.netPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                            {fmtSignedDollars(f.netPnl)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </section>

                <section className="dc-panel overflow-hidden">
                  <div className="px-4 py-3 border-b border-[var(--dc-border)]">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      GEX Positioning × Direction Edge Matrix
                    </h3>
                  </div>
                  <table className="w-full text-xs text-left font-mono tabular-nums">
                    <thead className="bg-slate-100/80 dark:bg-[#151b26] text-slate-500 dark:text-slate-400 border-b border-[var(--dc-border)]">
                      <tr>
                        <th className="py-2 px-4">GEX Bucket</th>
                        <th className="py-2 px-4 text-right">Trades</th>
                        <th className="py-2 px-4 text-right">Win %</th>
                        <th className="py-2 px-4 text-right">Net PnL</th>
                        <th className="py-2 px-4 text-right">Contrib %</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--dc-border)]">
                      {walkForward.gexBuckets.map((rg) => (
                        <tr key={rg.label}>
                          <td className="py-2 px-4 font-sans text-slate-200">{rg.label}</td>
                          <td className="py-2 px-4 text-right">{rg.trades}</td>
                          <td className="py-2 px-4 text-right">{rg.winRatePct}%</td>
                          <td className={`py-2 px-4 text-right font-semibold ${rg.netPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                            {fmtSignedDollars(rg.netPnl)}
                          </td>
                          <td className="py-2 px-4 text-right">{rg.returnContributionPct}%</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </section>
              </div>

              {/* Parameter Sensitivity Grid (SL x TP Stability Matrix for PineScript runs) */}
              {activeRun.pineCode && (
                <section className="dc-panel p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-semibold text-slate-100">
                        SL × TP Parameter Sensitivity Heatmap ({activeRun.name})
                      </h3>
                      <p className="text-xs text-slate-400">
                        Sweeps Stop Loss and Take Profit multipliers (0.75× to 1.50×) across loaded candles to verify edge robustness.
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={!session || !session.candles.length}
                      onClick={() => {
                        if (!session || !activeRun.pineCode) return;
                        const cells = runParameterSensitivityMatrix({
                          symbol: activeRun.symbol,
                          timeframe: activeRun.timeframe,
                          startDate: session.start_date,
                          endDate: session.end_date,
                          candles: session.candles,
                          greeksTimeline: session.greeks_timeline,
                          pineCode: activeRun.pineCode,
                          qty: orderQty,
                          pointMultiplier: session.point_multiplier,
                          initialCapital: activeRun.initialCapital,
                          htfTimeframe: activeRun.htfTimeframe || 'none',
                          stressConfig: activeRun.stressConfig || stressConfig,
                          fillAssumption,
                        });
                        setSensitivityGrid({ runId: activeRun.id, cells });
                      }}
                      className="px-3 py-1.5 rounded bg-sky-600 hover:bg-sky-500 disabled:opacity-40 text-white text-xs font-semibold"
                    >
                      Run 4×4 Sensitivity Grid
                    </button>
                  </div>

                  {sensitivityGrid && sensitivityGrid.runId === activeRun.id && (
                    <div className="overflow-x-auto border border-[var(--dc-border)] rounded">
                      <table className="w-full text-xs text-center font-mono tabular-nums">
                        <thead className="bg-[#151b26] text-slate-400 border-b border-[var(--dc-border)]">
                          <tr>
                            <th className="py-2 px-3 text-left">SL \ TP Scale</th>
                            {[0.75, 1.0, 1.25, 1.5].map((tpS) => (
                              <th key={tpS} className="py-2 px-3">
                                TP ×{tpS.toFixed(2)}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--dc-border)]">
                          {[0.75, 1.0, 1.25, 1.5].map((slS) => (
                            <tr key={slS}>
                              <td className="py-2 px-3 text-left font-semibold text-slate-300">SL ×{slS.toFixed(2)}</td>
                              {[0.75, 1.0, 1.25, 1.5].map((tpS) => {
                                const cell = sensitivityGrid.cells.find((c) => c.slScale === slS && c.tpScale === tpS);
                                const pos = (cell?.netPnl ?? 0) >= 0;
                                return (
                                  <td
                                    key={tpS}
                                    className={`py-2 px-3 ${
                                      pos ? 'bg-emerald-500/10 text-emerald-300' : 'bg-rose-500/10 text-rose-300'
                                    }`}
                                  >
                                    <div className="font-semibold">{cell ? fmtSignedDollars(cell.netPnl) : '—'}</div>
                                    <div className="text-[10px] text-slate-400">
                                      SR {cell?.sharpeRatio ?? 0} · {cell?.winRatePct ?? 0}%
                                    </div>
                                  </td>
                                );
                              })}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
