import type { ChartOverlaySeries, ChartTimezone } from '../../lib/quantMath';

export type DrawingTool =
  | 'pan'
  | 'vp_range'
  | 'trendline'
  | 'hline'
  | 'rect'
  | 'fib'
  | 'avwap'
  | 'measure'
  | 'date_price_range'
  | 'long_pos'
  | 'short_pos';

export type ChartTheme = 'classic' | 'dark';

export type GexDisplayMode = 'lines' | 'zones' | 'both';

export type FootprintDisplayMode = 'bid_ask' | 'volume' | 'delta' | 'bid_ask_hist';

export interface FixedVpRange {
  t1: number;
  t2: number;
}

export interface FixedVpSnapshot {
  id: string;
  name: string;
  t1: number;
  t2: number;
  visible: boolean;
  color: string;
}

export interface DrawingTemplate {
  id: string;
  name: string;
  color: string;
  lineWidth: number;
  dashed: boolean;
}

export interface ChartDrawing {
  id: string;
  type: 'trendline' | 'hline' | 'rect' | 'fib' | 'avwap' | 'measure' | 'date_price_range' | 'long_pos' | 'short_pos';
  t1: number;
  p1: number;
  t2?: number;
  p2?: number;
  p3?: number;
  color: string;
  lineWidth?: number;
  dashed?: boolean;
  showExtensions?: boolean;
}

export type SelectedChartObject = { kind: 'drawing'; id: string } | { kind: 'vp_range' } | null;

export type IndicatorPanelView =
  | 'all'
  | 'vwap'
  | 'rsi'
  | 'cvd'
  | 'ema'
  | 'dom'
  | 'style';

export interface ChartStyleCfg {
  candleOpacity: number;
  wickOpacity: number;
  cellTextOpacity: number;
  showCountdown: boolean;
  sessionShading: boolean;
  footprintMode: FootprintDisplayMode;
}

export interface VwapIndicatorCfg {
  enabled: boolean;
  visible: boolean;
  anchor: 'session' | 'daily' | 'weekly' | 'monthly';
  source: 'hlc3' | 'ohlc4' | 'hl2' | 'close';
  lineColor: string;
  lineWidth?: number;
  lineStyle?: 'solid' | 'dashed';
  band1Enabled: boolean;
  band1Mult: number;
  band1Color: string;
  band2Enabled: boolean;
  band2Mult: number;
  band2Color: string;
  band3Enabled: boolean;
  band3Mult: number;
  band3Color: string;
  fillBands: boolean;
  showHistoric: boolean;
  autoSwingHigh: boolean;
  autoSwingLow: boolean;
  swingLookback: number;
  showBandLabels: boolean;
}

export type PriceSource = 'close' | 'open' | 'high' | 'low' | 'hl2' | 'hlc3' | 'ohlc4';

export interface EmaLineCfg {
  id: string;
  enabled: boolean;
  period: number;
  source: PriceSource;
  color: string;
  lineWidth: number;
  lineStyle: 'solid' | 'dashed';
}

export interface EmaIndicatorCfg {
  enabled: boolean;
  visible: boolean;
  showLabels: boolean;
  lines: EmaLineCfg[];
}

export interface RsiIndicatorCfg {
  enabled: boolean;
  visible: boolean;
  period: number;
  source: PriceSource;
  ob: number;
  os: number;
  lineColor: string;
  lineWidth: number;
  obColor: string;
  osColor: string;
  showBandFill: boolean;
  showMidline: boolean;
  paneHeight: number;
}

export interface CvdIndicatorCfg {
  lineColor: string;
  lineWidth: number;
  posBarColor: string;
  negBarColor: string;
  showHistogram: boolean;
  showDivergence: boolean;
  showZeroLine: boolean;
  paneHeight: number;
}

export interface HvnIndicatorCfg {
  enabled: boolean;
  visible: boolean;
  minImbalancePct: number;
  volRatioThreshold: number;
  maxZones: number;
  hideMitigated: boolean;
  showBadges: boolean;
  showHistoric: boolean;
  historicBars: number;
}

export interface AnchoredVpCfg {
  enabled: boolean;
  visible: boolean;
  anchor: 'hourly' | 'daily' | 'weekly' | 'monthly';
  bars: number;
  vaPct: number;
  widthPct: number;
  showPoc: boolean;
  showVaLines: boolean;
  vaColor: string;
  pocColor: string;
  showDevelopingVa: boolean;
  nodeColorMode: 'total' | 'bid_ask' | 'delta';
}

export interface CompositeVpCfg {
  enabled: boolean;
  visible: boolean;
  lookbackDays: number;
  vaPct: number;
  widthPx: number;
  showPoc: boolean;
  showVaLines: boolean;
  vaColor: string;
  pocColor: string;
  nodeColorMode: 'total' | 'bid_ask' | 'delta';
}

export interface SimpleTpoCfg {
  enabled: boolean;
  visible: boolean;
  anchor: 'daily' | 'session';
  blockMinutes: number;
  showPoc: boolean;
  showVa: boolean;
  opacity: number;
  color: string;
  pocColor: string;
}

export interface DeltaFlipCfg {
  enabled: boolean;
  visible: boolean;
  minDeltaMag: number;
  bullColor: string;
  bearColor: string;
  showLabels: boolean;
}

export interface PoorHighLowCfg {
  enabled: boolean;
  visible: boolean;
  toleranceTicks: number;
  hideMitigated: boolean;
  highColor: string;
  lowColor: string;
}

export interface OrbCfg {
  enabled: boolean;
  visible: boolean;
  durationMins: 5 | 15 | 30 | 60;
  showMid: boolean;
  showTargets: boolean;
  showHistoric: boolean;
  boxColor: string;
}

export interface GexTrailCfg {
  show15mTrail: boolean;
  showDexZones?: boolean;
  showTouchInteractions?: boolean;
  touchLockRadiusMult?: number;
  cwColor: string;
  pwColor: string;
  flipColor: string;
  lineWidth: number;
  lineStyle: 'solid' | 'dashed';
}

export interface BubblesIndicatorCfg {
  enabled: boolean;
  visible: boolean;
  showAbsorption: boolean;
  showExhaustion: boolean;
  bullColor: string;
  bearColor: string;
  minLots: number;
  volRatio: number;
  sizeScale: number;
  opacity: number;
}

export interface DomDepthCfg {
  enabled: boolean;
  visible: boolean;
  labelMinSize: number;
  maxWidthPx: number;
  maxLevels: number;
  minSizeFilter: number;
  showPullStack: boolean;
  showSpoofAlerts: boolean;
  bidColor?: string;
  askColor?: string;
  opacity?: number;
  showSpreadLines?: boolean;
  barHeightPx?: number;
}

export interface SessionLevelsCfg {
  enabled: boolean;
  visible: boolean;
  showNakedPocs: boolean;
  showDevelopingVa: boolean;
  showPriorDay: boolean;
  showOvernight: boolean;
  showInitialBalance: boolean;
  showHistoric: boolean;
}

export interface DepthHistoryFrame {
  t: number;
  mid: number;
  bids: { price: number; size: number }[];
  asks: { price: number; size: number }[];
}

export interface ReplaySimPosition {
  side: 'LONG' | 'SHORT';
  qty: number;
  entryPrice: number;
  entryTime: number;
  slPrice: number | null;
  tpPrice: number | null;
}

export interface ReplaySimTrade {
  id: string;
  side: 'LONG' | 'SHORT';
  qty: number;
  entryPrice: number;
  exitPrice: number;
  entryTime: number;
  exitTime: number;
  pnlDollars: number;
  reason: 'TP' | 'SL' | 'MANUAL' | 'REVERSE';
}

export interface ChartPositionZone {
  id: string;
  side: 'LONG' | 'SHORT';
  entryPrice: number;
  entryTime: number;
  tpPrice?: number | null;
  tp1Price?: number | null;
  slPrice?: number | null;
  qty: number;
  pointMultiplier?: number;
  unrealizedDollars?: number;
}

export type CandleColorway =
  | 'red_green'
  | 'purple_white'
  | 'white_black'
  | 'white_gold'
  | 'emerald_coral'
  | 'cyan_magenta';

export interface ColorwaySpec {
  id: CandleColorway;
  label: string;
  bullFill: string;
  bearFill: string;
  bullBorderDark: string;
  bearBorderDark: string;
  bullBorderLight: string;
  bearBorderLight: string;
  bullHeatDark: [string, string, string];
  bearHeatDark: [string, string, string];
  bullHeatLight: [string, string, string];
  bearHeatLight: [string, string, string];
}

export const CANDLE_COLORWAYS: ColorwaySpec[] = [
  {
    id: 'red_green',
    label: 'Red & Green',
    bullFill: '#26a69a',
    bearFill: '#ef5350',
    bullBorderDark: '#26a69a',
    bearBorderDark: '#ef5350',
    bullBorderLight: '#0f766e',
    bearBorderLight: '#dc2626',
    bullHeatDark: ['rgba(16,185,129,0.12)', 'rgba(16,185,129,0.25)', 'rgba(16,185,129,0.44)'],
    bearHeatDark: ['rgba(239,68,68,0.12)', 'rgba(239,68,68,0.25)', 'rgba(239,68,68,0.44)'],
    bullHeatLight: ['rgba(16,185,129,0.14)', 'rgba(16,185,129,0.28)', 'rgba(16,185,129,0.46)'],
    bearHeatLight: ['rgba(239,68,68,0.14)', 'rgba(239,68,68,0.28)', 'rgba(239,68,68,0.46)'],
  },
  {
    id: 'purple_white',
    label: 'Purple & White',
    bullFill: '#f8fafc',
    bearFill: '#8b5cf6',
    bullBorderDark: '#f8fafc',
    bearBorderDark: '#a78bfa',
    bullBorderLight: '#475569',
    bearBorderLight: '#6d28d9',
    bullHeatDark: ['rgba(248,250,252,0.10)', 'rgba(248,250,252,0.20)', 'rgba(248,250,252,0.34)'],
    bearHeatDark: ['rgba(139,92,246,0.16)', 'rgba(139,92,246,0.32)', 'rgba(139,92,246,0.50)'],
    bullHeatLight: ['#f1f5f9', '#e2e8f0', '#cbd5e1'],
    bearHeatLight: ['#ede9fe', '#ddd6fe', '#c4b5fd'],
  },
  {
    id: 'white_black',
    label: 'White & Black',
    bullFill: '#f8fafc',
    bearFill: '#0f172a',
    bullBorderDark: '#ffffff',
    bearBorderDark: '#64748b',
    bullBorderLight: '#1e293b',
    bearBorderLight: '#020617',
    bullHeatDark: ['rgba(248,250,252,0.10)', 'rgba(248,250,252,0.20)', 'rgba(248,250,252,0.32)'],
    bearHeatDark: ['rgba(100,116,139,0.16)', 'rgba(100,116,139,0.28)', 'rgba(100,116,139,0.44)'],
    bullHeatLight: ['#f8fafc', '#e2e8f0', '#cbd5e1'],
    bearHeatLight: ['#cbd5e1', '#94a3b8', '#64748b'],
  },
  {
    id: 'white_gold',
    label: 'White & Gold',
    bullFill: '#f8fafc',
    bearFill: '#f59e0b',
    bullBorderDark: '#f8fafc',
    bearBorderDark: '#fbbf24',
    bullBorderLight: '#475569',
    bearBorderLight: '#b45309',
    bullHeatDark: ['rgba(248,250,252,0.10)', 'rgba(248,250,252,0.20)', 'rgba(248,250,252,0.34)'],
    bearHeatDark: ['rgba(245,158,11,0.15)', 'rgba(245,158,11,0.30)', 'rgba(245,158,11,0.48)'],
    bullHeatLight: ['#f8fafc', '#e2e8f0', '#cbd5e1'],
    bearHeatLight: ['#fef3c7', '#fde68a', '#fcd34d'],
  },
  {
    id: 'emerald_coral',
    label: 'Emerald & Coral',
    bullFill: '#10b981',
    bearFill: '#f43f5e',
    bullBorderDark: '#34d399',
    bearBorderDark: '#fb7185',
    bullBorderLight: '#047857',
    bearBorderLight: '#be123c',
    bullHeatDark: ['rgba(16,185,129,0.14)', 'rgba(16,185,129,0.28)', 'rgba(16,185,129,0.46)'],
    bearHeatDark: ['rgba(244,63,94,0.14)', 'rgba(244,63,94,0.28)', 'rgba(244,63,94,0.46)'],
    bullHeatLight: ['#d1fae5', '#a7f3d0', '#6ee7b7'],
    bearHeatLight: ['#ffe4e6', '#fecdd3', '#fda4af'],
  },
  {
    id: 'cyan_magenta',
    label: 'Cyan & Magenta',
    bullFill: '#06b6d4',
    bearFill: '#ec4899',
    bullBorderDark: '#22d3ee',
    bearBorderDark: '#f472b6',
    bullBorderLight: '#0e7490',
    bearBorderLight: '#be185d',
    bullHeatDark: ['rgba(6,182,212,0.14)', 'rgba(6,182,212,0.28)', 'rgba(6,182,212,0.46)'],
    bearHeatDark: ['rgba(236,72,153,0.14)', 'rgba(236,72,153,0.28)', 'rgba(236,72,153,0.46)'],
    bullHeatLight: ['#cffafe', '#a5f3fc', '#67e8f9'],
    bearHeatLight: ['#fce7f3', '#fbcfe8', '#f9a8d4'],
  },
];

export const FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
export const FIB_EXTENSION_LEVELS = [1.272, 1.618, 2.0, 2.618];
export const TPO_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
export const DRAWING_COLORS = ['#38bdf8', '#22c55e', '#f59e0b', '#ef4444', '#a78bfa', '#e2e8f0'];

export type { ChartOverlaySeries, ChartTimezone };
