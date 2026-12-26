import {
  getTickSize,
  type BacktestChartMarker,
  type BacktestRunResult,
  type BacktestTrade,
  type ChartOverlaySeries,
  type FillAssumption,
  type GexZoneFrame,
  type HistoricalGreekProfile,
  type MonteCarloResult,
  type OrderflowCandle,
  type OrderflowTimeframe,
  type TradeSnapshotContext,
} from '../lib/quantMath';
import { getFuturesSessionDayKey } from './chart/chartTimeAndSession';
import { inspectPineV5V6Script, runPineV5V6Backtest } from '../lib/pineV5V6Engine';

export type StructuralTpTarget =
  | 'NONE'
  | 'HVN'
  | 'LVN'
  | 'HVN_OR_LVN'
  | 'POC'
  | 'VAH'
  | 'VAL'
  | 'VWAP'
  | 'CALL_WALL'
  | 'PUT_WALL';

export interface ParsedPineRiskRules {
  maxIntradayLossDollars: number | null;
  maxIntradayLossPct: number | null;
  maxPositionSize: number | null;
  maxIntradayFilledOrders: number | null;
  maxConsLossDays: number | null;
}

export interface ParsedPineRules {
  strategyTitle: string;
  longConditions: string[];
  shortConditions: string[];
  stopLossPct: number | null;
  takeProfitPct: number | null;
  stopLossTicks: number | null;
  takeProfitTicks: number | null;
  trailingStopTicks: number | null;
  breakevenTriggerTicks: number | null;
  exitEod: boolean;
  cooldownBars: number;
  maxTradesPerDay: number;
  tpTarget: StructuralTpTarget;
  parsedQty: number | null;
  riskRules: ParsedPineRiskRules;
  customIndicators: Array<{
    varName: string;
    kind: 'ema' | 'sma' | 'rsi' | 'atr' | 'highest' | 'lowest';
    period: number;
    source?: string;
  }>;
  warnings: string[];
  isValid: boolean;
}

export interface SignalDebugBar {
  t: number;
  close: number;
  ema9: number;
  ema21: number;
  vwap: number;
  rsi14: number;
  delta: number;
  cvd: number;
  netGex: number;
  fired: 'LONG' | 'SHORT' | 'NONE';
  longChecks: Array<{ expr: string; passed: boolean }>;
  shortChecks: Array<{ expr: string; passed: boolean }>;
}

const greekTimelineCache = new WeakMap<
  HistoricalGreekProfile[],
  { byDate: Map<string, HistoricalGreekProfile>; sorted: HistoricalGreekProfile[] }
>();

export function matchGreekProfileForCandle(
  ts: number,
  timeline: HistoricalGreekProfile[],
): HistoricalGreekProfile | null {
  if (!timeline.length) return null;
  let cached = greekTimelineCache.get(timeline);
  if (!cached) {
    const byDate = new Map<string, HistoricalGreekProfile>();
    for (let i = 0; i < timeline.length; i++) {
      byDate.set(timeline[i].date, timeline[i]);
    }
    const sorted = [...timeline].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    cached = { byDate, sorted };
    greekTimelineCache.set(timeline, cached);
  }
  const sessionDate = getFuturesSessionDayKey(ts);
  const exactSession = cached.byDate.get(sessionDate);
  if (exactSession) return exactSession;
  const isoDate = new Date(ts).toISOString().slice(0, 10);
  const exactIso = cached.byDate.get(isoDate);
  if (exactIso) return exactIso;

  const { sorted } = cached;
  let lo = 0;
  let hi = sorted.length - 1;
  let best = sorted[0];
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid].date <= sessionDate) {
      best = sorted[mid];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/**
 * Resolves the active Greek/GEX/DEX profile strictly causally (f.t <= ts) by overlaying
 * the latest recorded intraday GexZoneFrame (live 1s / chain_refresh / alpaca_5m / vault)
 * onto the daily HistoricalGreekProfile when available.
 */
export function resolveGreekProfileAtTimestamp(
  ts: number,
  timeline: HistoricalGreekProfile[],
  intradayFrames?: GexZoneFrame[],
): HistoricalGreekProfile | null {
  const daily = matchGreekProfileForCandle(ts, timeline);
  if (!intradayFrames || !intradayFrames.length) return daily;

  // Binary search for latest frame with f.t <= ts
  let lo = 0;
  let hi = intradayFrames.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (intradayFrames[mid].t <= ts) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (idx < 0) return daily;
  const frame = intradayFrames[idx];
  const ageMs = ts - frame.t;
  const isIntradaySrc =
    frame.feed === '15M' ||
    frame.source === '1s' ||
    frame.source === 'chain_refresh' ||
    frame.source === 'candle_close' ||
    frame.source === 'candle_mid' ||
    frame.source === 'alpaca_5m' ||
    frame.source === 'vault';
  // Use intraday frame if within 24h; for daily archive frames, only if same session day or newer than daily profile
  if (isIntradaySrc && ageMs > 24 * 3_600_000) return daily;
  if (!isIntradaySrc && daily && frame.t < daily.ts - 6 * 3_600_000) return daily;

  const overlaidRows =
    Array.isArray(frame.strikes) && frame.strikes.length > 0
      ? frame.strikes.map((st) => ({
          strike: st.s,
          nq_strike: st.s,
          gex: st.g,
          dex: st.d ?? 0,
          call_oi: 0,
          put_oi: 0,
          call_vol: 0,
          put_vol: 0,
        }))
      : daily?.strike_rows || [];

  const srcTag =
    frame.source === 'alpaca_5m'
      ? 'Alpaca 5m Intraday Options'
      : frame.source === 'vault'
        ? 'Recorded Vault Snapshot'
        : frame.source === '1s' || frame.source === 'chain_refresh' || frame.source === 'candle_close' || frame.source === 'candle_mid'
          ? 'Recorded Live Intraday Frame'
          : frame.source === 'deribit'
            ? 'Deribit Historical Flow'
            : daily?.source_label || 'Archived Options';

  if (!daily) {
    return {
      ts: frame.t,
      date: new Date(frame.t).toISOString().slice(0, 10),
      mode: frame.source === 'deribit' ? 'deribit_flow' : frame.source === 'eod_archive' ? 'eod_archive' : 'vault_exact',
      source_label: srcTag,
      spot: frame.spot,
      vix: 0,
      iv_pct: 18,
      vvix: 0,
      rv20: 0,
      em_1sd: 0,
      upper_1sd: frame.spot,
      lower_1sd: frame.spot,
      net_gex: frame.net_gex,
      net_dex: typeof frame.net_dex === 'number' && Number.isFinite(frame.net_dex) ? frame.net_dex : null,
      net_vanna: null,
      net_charm: null,
      net_vega: null,
      net_theta: null,
      call_wall_nq: frame.call_wall_nq,
      put_wall_nq: frame.put_wall_nq,
      gamma_flip_nq: frame.gamma_flip_nq,
      regime: frame.net_gex >= 0 ? 'Positive GEX Regime (Mean-Reverting)' : 'Negative GEX Regime (Volatile)',
      atm_delta: 0.5,
      atm_gamma: 0,
      atm_vega: 0,
      atm_theta: 0,
      atm_vanna: 0,
      atm_charm: 0,
      strike_rows: overlaidRows,
    };
  }

  return {
    ...daily,
    ts: frame.t,
    mode: isIntradaySrc ? 'vault_exact' : daily.mode,
    source_label: isIntradaySrc ? srcTag : daily.source_label,
    spot: frame.spot > 0 ? frame.spot : daily.spot,
    net_gex: Number.isFinite(frame.net_gex) ? frame.net_gex : daily.net_gex,
    net_dex: typeof frame.net_dex === 'number' && Number.isFinite(frame.net_dex) ? frame.net_dex : daily.net_dex,
    call_wall_nq: frame.call_wall_nq ?? daily.call_wall_nq,
    put_wall_nq: frame.put_wall_nq ?? daily.put_wall_nq,
    gamma_flip_nq: frame.gamma_flip_nq ?? daily.gamma_flip_nq,
    regime: frame.net_gex >= 0 ? 'Positive GEX Regime (Mean-Reverting)' : 'Negative GEX Regime (Volatile)',
    strike_rows: overlaidRows.length > 0 ? overlaidRows : daily.strike_rows,
  };
}

interface BarContext {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  avgVolume: number;
  tickSize: number;
  ema9: number;
  ema21: number;
  ema50: number;
  sma20: number;
  sma50: number;
  prevEma9: number;
  prevEma21: number;
  prevClose: number;
  prevVwap: number;
  rsi14: number;
  atr14: number;
  highest20: number;
  lowest20: number;
  htf_close: number;
  htf_ema9: number;
  htf_ema21: number;
  htf_bull: boolean;
  htf_bear: boolean;
  htf_bias: number;
  vwap: number;
  poc: number;
  vah: number;
  val: number;
  hvn_above: number;
  hvn_below: number;
  lvn_above: number;
  lvn_below: number;
  poc_rejection_long: boolean;
  poc_rejection_short: boolean;
  vah_rejection_short: boolean;
  val_rejection_long: boolean;
  delta: number;
  cvd: number;
  absorption_buy: boolean;
  absorption_sell: boolean;
  net_gex: number;
  net_dex: number;
  net_vanna: number;
  net_charm: number;
  net_vega: number;
  net_theta: number;
  atm_delta: number;
  iv_pct: number;
  vix: number;
  call_wall: number;
  put_wall: number;
  gamma_flip: number;
  call_wall_dist: number;
  put_wall_dist: number;
  gamma_flip_dist: number;
  bar_delta: number;
  cvd_slope: number;
  near_cw: boolean;
  near_pw: boolean;
  near_flip: boolean;
  gex_bounce_long: boolean;
  gex_fade_short: boolean;
  abs_at_wall: boolean;
  positive_gex: boolean;
  negative_gex: boolean;
  above_flip: boolean;
  below_flip: boolean;
  custom: Record<string, number>;
  prevCustom: Record<string, number>;
}

function getVarVal(name: string, ctx: BarContext, usePrev = false): number {
  const k = name.trim().toLowerCase();
  if (usePrev) {
    if (k in ctx.prevCustom) return ctx.prevCustom[k];
    if (k === 'close') return ctx.prevClose;
    if (k === 'vwap' || k === 'ta.vwap') return ctx.prevVwap;
    if (k === 'ema9' || k === 'ema_9') return ctx.prevEma9;
    if (k === 'ema21' || k === 'ema_21') return ctx.prevEma21;
  }
  if (k in ctx.custom) return ctx.custom[k];
  switch (k) {
    case 'open':
      return ctx.open;
    case 'high':
      return ctx.high;
    case 'low':
      return ctx.low;
    case 'close':
      return ctx.close;
    case 'volume':
    case 'vol':
      return ctx.volume;
    case 'avg_volume':
    case 'avgvolume':
      return ctx.avgVolume;
    case 'tick_size':
    case 'syminfo.mintick':
      return ctx.tickSize;
    case 'ema9':
    case 'ema_9':
      return ctx.ema9;
    case 'ema21':
    case 'ema_21':
      return ctx.ema21;
    case 'ema50':
    case 'ema_50':
      return ctx.ema50;
    case 'sma20':
    case 'sma_20':
      return ctx.sma20;
    case 'sma50':
    case 'sma_50':
      return ctx.sma50;
    case 'rsi':
    case 'rsi14':
    case 'rsi_14':
      return ctx.rsi14;
    case 'atr':
    case 'atr14':
    case 'atr_14':
      return ctx.atr14;
    case 'highest':
    case 'highest20':
      return ctx.highest20;
    case 'lowest':
    case 'lowest20':
      return ctx.lowest20;
    case 'htf.close':
    case 'htf_close':
      return ctx.htf_close;
    case 'htf.ema9':
    case 'htf_ema9':
      return ctx.htf_ema9;
    case 'htf.ema21':
    case 'htf_ema21':
      return ctx.htf_ema21;
    case 'htf.bull':
    case 'htf_bull':
      return ctx.htf_bull ? 1 : 0;
    case 'htf.bear':
    case 'htf_bear':
      return ctx.htf_bear ? 1 : 0;
    case 'htf.bias':
    case 'htf_bias':
      return ctx.htf_bias;
    case 'vwap':
    case 'ta.vwap':
      return ctx.vwap;
    case 'poc':
    case 'vp_poc':
      return ctx.poc;
    case 'vah':
    case 'vp_vah':
      return ctx.vah;
    case 'val':
    case 'vp_val':
      return ctx.val;
    case 'hvn':
    case 'hvn_above':
      return ctx.hvn_above;
    case 'hvn_below':
      return ctx.hvn_below;
    case 'lvn':
    case 'lvn_above':
      return ctx.lvn_above;
    case 'lvn_below':
      return ctx.lvn_below;
    case 'poc_rejection_long':
    case 'rejection_poc_long':
      return ctx.poc_rejection_long ? 1 : 0;
    case 'poc_rejection_short':
    case 'rejection_poc_short':
      return ctx.poc_rejection_short ? 1 : 0;
    case 'vah_rejection_short':
      return ctx.vah_rejection_short ? 1 : 0;
    case 'val_rejection_long':
      return ctx.val_rejection_long ? 1 : 0;
    case 'delta':
      return ctx.delta;
    case 'cvd':
      return ctx.cvd;
    case 'absorption':
      return ctx.absorption_buy || ctx.absorption_sell ? 1 : 0;
    case 'absorption_buy':
      return ctx.absorption_buy ? 1 : 0;
    case 'absorption_sell':
      return ctx.absorption_sell ? 1 : 0;
    case 'net_gex':
    case 'gex':
      return ctx.net_gex;
    case 'net_dex':
    case 'dex':
      return ctx.net_dex;
    case 'net_vanna':
    case 'vanna':
      return ctx.net_vanna;
    case 'net_charm':
    case 'charm':
      return ctx.net_charm;
    case 'net_vega':
    case 'vega':
      return ctx.net_vega;
    case 'net_theta':
    case 'theta':
      return ctx.net_theta;
    case 'atm_delta':
      return ctx.atm_delta;
    case 'iv_pct':
    case 'iv':
      return ctx.iv_pct;
    case 'vix':
      return ctx.vix;
    case 'call_wall':
    case 'call_wall_nq':
      return ctx.call_wall;
    case 'put_wall':
    case 'put_wall_nq':
      return ctx.put_wall;
    case 'gamma_flip':
    case 'gamma_flip_nq':
      return ctx.gamma_flip;
    case 'call_wall_dist':
      return ctx.call_wall_dist;
    case 'put_wall_dist':
      return ctx.put_wall_dist;
    case 'gamma_flip_dist':
      return ctx.gamma_flip_dist;
    case 'bar_delta':
      return ctx.bar_delta;
    case 'cvd_slope':
      return ctx.cvd_slope;
    case 'near_cw':
      return ctx.near_cw ? 1 : 0;
    case 'near_pw':
      return ctx.near_pw ? 1 : 0;
    case 'near_flip':
      return ctx.near_flip ? 1 : 0;
    case 'gex_bounce_long':
      return ctx.gex_bounce_long ? 1 : 0;
    case 'gex_fade_short':
      return ctx.gex_fade_short ? 1 : 0;
    case 'abs_at_wall':
      return ctx.abs_at_wall ? 1 : 0;
    case 'positive_gex':
      return ctx.positive_gex ? 1 : 0;
    case 'negative_gex':
      return ctx.negative_gex ? 1 : 0;
    case 'above_flip':
      return ctx.above_flip ? 1 : 0;
    case 'below_flip':
      return ctx.below_flip ? 1 : 0;
    case 'true':
      return 1;
    case 'false':
      return 0;
    default: {
      const n = Number(k);
      return Number.isFinite(n) ? n : 0;
    }
  }
}

function stripOuterParens(expr: string): string {
  let s = expr.trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0;
    let wrapped = true;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '(') depth++;
      else if (s[i] === ')') depth--;
      if (depth === 0 && i < s.length - 1) {
        wrapped = false;
        break;
      }
    }
    if (!wrapped) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function splitTopLevelKeyword(expr: string, kw: 'and' | 'or'): string[] {
  const parts: string[] = [];
  let depth = 0;
  let last = 0;
  const lower = expr.toLowerCase();
  const re = kw === 'or' ? /\bor\b/g : /\band\b/g;
  for (let i = 0; i < expr.length; i++) {
    if (expr[i] === '(') depth++;
    else if (expr[i] === ')') depth = Math.max(0, depth - 1);
  }
  depth = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === '(') {
      depth++;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0) {
      re.lastIndex = i;
      const m = re.exec(lower);
      if (m && m.index === i) {
        const beforeOk = i === 0 || /\s|\)/.test(expr[i - 1]);
        const afterIdx = i + kw.length;
        const afterOk = afterIdx >= expr.length || /\s|\(/.test(expr[afterIdx]);
        if (beforeOk && afterOk) {
          parts.push(expr.slice(last, i).trim());
          last = afterIdx;
          i = afterIdx - 1;
        }
      }
    }
  }
  if (last === 0) return [expr];
  parts.push(expr.slice(last).trim());
  return parts.filter(Boolean);
}

function evalArithmeticExpr(expr: string, ctx: BarContext, usePrev = false): number {
  const s = stripOuterParens(expr);
  if (!s) return 0;

  // math.abs(...) / abs(...)
  const absM = /^(?:math\.)?abs\s*\((.+)\)$/i.exec(s);
  if (absM) {
    return Math.abs(evalArithmeticExpr(absM[1], ctx, usePrev));
  }

  // Split top-level + / - (right to left, avoiding unary leading sign or scientific notation)
  let depth = 0;
  for (let i = s.length - 1; i > 0; i--) {
    const ch = s[i];
    if (ch === ')') depth++;
    else if (ch === '(') depth = Math.max(0, depth - 1);
    else if (depth === 0 && (ch === '+' || ch === '-')) {
      const prevChar = s[i - 1];
      if (/[\d a-zA-Z_)]/.test(prevChar) && prevChar.toLowerCase() !== 'e') {
        const left = evalArithmeticExpr(s.slice(0, i), ctx, usePrev);
        const right = evalArithmeticExpr(s.slice(i + 1), ctx, usePrev);
        return ch === '+' ? left + right : left - right;
      }
    }
  }

  // Split top-level * /
  depth = 0;
  for (let i = s.length - 1; i > 0; i--) {
    const ch = s[i];
    if (ch === ')') depth++;
    else if (ch === '(') depth = Math.max(0, depth - 1);
    else if (depth === 0 && (ch === '*' || ch === '/')) {
      const left = evalArithmeticExpr(s.slice(0, i), ctx, usePrev);
      const right = evalArithmeticExpr(s.slice(i + 1), ctx, usePrev);
      if (ch === '*') return left * right;
      return Math.abs(right) > 1e-9 ? left / right : 0;
    }
  }

  if (s.startsWith('-')) return -evalArithmeticExpr(s.slice(1), ctx, usePrev);
  if (s.startsWith('+')) return evalArithmeticExpr(s.slice(1), ctx, usePrev);
  return getVarVal(s, ctx, usePrev);
}

function findTopLevelComparison(expr: string): { lhs: string; op: string; rhs: string } | null {
  const ops = ['>=', '<=', '==', '!=', '>', '<'];
  let depth = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0) {
      for (const op of ops) {
        if (expr.slice(i, i + op.length) === op) {
          return {
            lhs: expr.slice(0, i).trim(),
            op,
            rhs: expr.slice(i + op.length).trim(),
          };
        }
      }
    }
  }
  return null;
}

function evalSimpleClause(expr: string, ctx: BarContext): boolean {
  const s = stripOuterParens(expr);
  if (!s) return false;
  const low = s.toLowerCase();
  if (low === 'false') return false;
  if (low === 'true') return true;
  if (low.startsWith('not ')) return !evalSimpleClause(s.slice(4), ctx);

  // Compound top-level OR / AND (respecting parentheses)
  const orParts = splitTopLevelKeyword(s, 'or');
  if (orParts.length > 1) return orParts.some((p) => evalSimpleClause(p, ctx));
  const andParts = splitTopLevelKeyword(s, 'and');
  if (andParts.length > 1) return andParts.every((p) => evalSimpleClause(p, ctx));

  // Crossover / Crossunder
  const crossOverM = /^(?:ta\.)?crossover\s*\(\s*([^,]+)\s*,\s*([^)]+)\s*\)$/i.exec(s);
  if (crossOverM) {
    const a = crossOverM[1].trim();
    const b = crossOverM[2].trim();
    return (
      evalArithmeticExpr(a, ctx, true) <= evalArithmeticExpr(b, ctx, true) &&
      evalArithmeticExpr(a, ctx, false) > evalArithmeticExpr(b, ctx, false)
    );
  }
  const crossUnderM = /^(?:ta\.)?crossunder\s*\(\s*([^,]+)\s*,\s*([^)]+)\s*\)$/i.exec(s);
  if (crossUnderM) {
    const a = crossUnderM[1].trim();
    const b = crossUnderM[2].trim();
    return (
      evalArithmeticExpr(a, ctx, true) >= evalArithmeticExpr(b, ctx, true) &&
      evalArithmeticExpr(a, ctx, false) < evalArithmeticExpr(b, ctx, false)
    );
  }

  const cmp = findTopLevelComparison(s);
  if (cmp) {
    const lhs = evalArithmeticExpr(cmp.lhs, ctx);
    const rhs = evalArithmeticExpr(cmp.rhs, ctx);
    if (cmp.op === '>=') return lhs >= rhs;
    if (cmp.op === '<=') return lhs <= rhs;
    if (cmp.op === '>') return lhs > rhs;
    if (cmp.op === '<') return lhs < rhs;
    if (cmp.op === '==') return Math.abs(lhs - rhs) < 1e-6;
    if (cmp.op === '!=') return Math.abs(lhs - rhs) >= 1e-6;
  }
  return evalArithmeticExpr(s, ctx) > 0;
}

export function extractRulesFromPineCode(
  pineCode: string,
  fallback?: {
    longConditions?: string[];
    shortConditions?: string[];
    stopLossPct?: number;
    takeProfitPct?: number;
    stopLossTicks?: number;
    takeProfitTicks?: number;
    tpTarget?: StructuralTpTarget;
  },
): ParsedPineRules {
  const warnings: string[] = [];
  const rawLines = pineCode
    .split(/\r?\n/)
    .map((l) => l.replace(/\/\/.*$/, '').trim())
    .filter(Boolean);

  const stratMatch = /strategy\s*\(\s*["']([^"']+)["']/i.exec(pineCode);
  const strategyTitle = stratMatch ? stratMatch[1].trim() : 'Custom PineScript Strategy';

  const qtyMatch =
    /default_qty_value\s*=\s*([0-9]+(?:\.[0-9]+)?)/i.exec(pineCode) ||
    /(?:qty|contracts|size)\s*=\s*(?:input\.(?:int|float)\s*\(\s*)?([0-9]+(?:\.[0-9]+)?)/i.exec(pineCode);
  const parsedQty = qtyMatch ? Math.max(0.01, Number(qtyMatch[1])) : null;

  const slPctM = /(?:stopLossPct|slPct|sl_pct|stop_loss_pct)\s*=\s*(?:input\.(?:float|int)\s*\(\s*)?([0-9]+(?:\.[0-9]+)?)/i.exec(pineCode);
  const tpPctM = /(?:takeProfitPct|tpPct|tp_pct|take_profit_pct)\s*=\s*(?:input\.(?:float|int)\s*\(\s*)?([0-9]+(?:\.[0-9]+)?)/i.exec(pineCode);
  const slTickM =
    /(?:stopLossTicks|slTicks|sl_ticks|stop_loss_ticks)\s*=\s*(?:input\.(?:int|float)\s*\(\s*)?([0-9]+(?:\.[0-9]+)?)/i.exec(pineCode) ||
    /strategy\.exit\([^)]*loss\s*=\s*([0-9]+(?:\.[0-9]+)?)/i.exec(pineCode);
  const tpTickM =
    /(?:takeProfitTicks|tpTicks|tp_ticks|take_profit_ticks)\s*=\s*(?:input\.(?:int|float)\s*\(\s*)?([0-9]+(?:\.[0-9]+)?)/i.exec(pineCode) ||
    /strategy\.exit\([^)]*profit\s*=\s*([0-9]+(?:\.[0-9]+)?)/i.exec(pineCode);

  const tpTargetM = /(?:tpTarget|tp_target|takeProfitTarget|tp_mode)\s*=\s*["']([^"']+)["']/i.exec(pineCode);
  let tpTarget: StructuralTpTarget = fallback?.tpTarget ?? 'NONE';
  if (tpTargetM) {
    const rawT = tpTargetM[1].trim().toUpperCase();
    if (rawT.includes('HVN') && rawT.includes('LVN')) tpTarget = 'HVN_OR_LVN';
    else if (rawT === 'HVN') tpTarget = 'HVN';
    else if (rawT === 'LVN') tpTarget = 'LVN';
    else if (rawT === 'POC') tpTarget = 'POC';
    else if (rawT === 'VAH') tpTarget = 'VAH';
    else if (rawT === 'VAL') tpTarget = 'VAL';
    else if (rawT === 'VWAP') tpTarget = 'VWAP';
    else if (rawT.includes('CALL')) tpTarget = 'CALL_WALL';
    else if (rawT.includes('PUT')) tpTarget = 'PUT_WALL';
  }

  const trailTickM =
    /(?:trailingStopTicks|trailTicks|trail_ticks|trailing_stop_ticks)\s*=\s*(?:input\.(?:int|float)\s*\(\s*)?([0-9]+(?:\.[0-9]+)?)/i.exec(
      pineCode,
    );
  const beTickM =
    /(?:breakevenTriggerTicks|beTriggerTicks|beTicks|be_ticks|breakeven_trigger_ticks)\s*=\s*(?:input\.(?:int|float)\s*\(\s*)?([0-9]+(?:\.[0-9]+)?)/i.exec(
      pineCode,
    );
  const exitEodM =
    /(?:exitEod|closeAtEod|exit_eod|close_at_eod)\s*=\s*(?:input\.bool\s*\(\s*)?(true|false|1|0)/i.exec(pineCode);
  const cooldownM = /(?:cooldownBars|cooldown_bars)\s*=\s*(?:input\.int\s*\(\s*)?([0-9]+)/i.exec(pineCode);
  const maxDayM = /(?:maxTradesPerDay|max_trades_per_day)\s*=\s*(?:input\.int\s*\(\s*)?([0-9]+)/i.exec(pineCode);

  const stopLossTicks = slTickM ? Math.max(0.5, Number(slTickM[1])) : fallback?.stopLossTicks ? fallback.stopLossTicks : null;
  const takeProfitTicks = tpTickM ? Math.max(0.5, Number(tpTickM[1])) : fallback?.takeProfitTicks ? fallback.takeProfitTicks : null;
  const trailingStopTicks = trailTickM && Number(trailTickM[1]) > 0 ? Math.max(1, Number(trailTickM[1])) : null;
  const breakevenTriggerTicks = beTickM && Number(beTickM[1]) > 0 ? Math.max(1, Number(beTickM[1])) : null;
  const exitEod = exitEodM ? exitEodM[1].toLowerCase() === 'true' || exitEodM[1] === '1' : false;
  const cooldownBars = cooldownM ? Math.max(0, Math.min(100, Number(cooldownM[1]) || 0)) : 0;
  const maxTradesPerDay = maxDayM ? Math.max(0, Math.min(100, Number(maxDayM[1]) || 0)) : 0;

  const stopLossPct = slPctM
    ? Math.max(0.01, Number(slPctM[1]))
    : stopLossTicks !== null
      ? null
      : fallback?.stopLossPct ?? null;
  const takeProfitPct = tpPctM
    ? Math.max(0.01, Number(tpPctM[1]))
    : takeProfitTicks !== null
      ? null
      : fallback?.takeProfitPct ?? null;

  const customIndicators: ParsedPineRules['customIndicators'] = [];
  const customAssigns = new Map<string, string>();
  const skipBoolKeys = new Set([
    'stoplosspct',
    'takeprofitpct',
    'stoplossticks',
    'takeprofitticks',
    'trailingstopticks',
    'trailticks',
    'trail_ticks',
    'trailing_stop_ticks',
    'breakeventriggerticks',
    'betriggerticks',
    'beticks',
    'be_ticks',
    'breakeven_trigger_ticks',
    'exiteod',
    'closeateod',
    'exit_eod',
    'close_at_eod',
    'cooldownbars',
    'cooldown_bars',
    'maxtradesperday',
    'max_trades_per_day',
    'tptarget',
    'tp_target',
  ]);
  for (const line of rawLines) {
    const mInd = /^([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*ta\.(ema|sma|rsi|highest|lowest)\s*\(\s*([^,]+?)\s*,\s*(\d+)\s*\)/i.exec(line);
    if (mInd) {
      customIndicators.push({
        varName: mInd[1].trim().toLowerCase(),
        kind: mInd[2].toLowerCase() as 'ema' | 'sma' | 'rsi' | 'highest' | 'lowest',
        source: mInd[3].trim().toLowerCase(),
        period: Math.max(2, Math.min(300, Number(mInd[4]) || 14)),
      });
      continue;
    }
    const mAtr = /^([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*ta\.atr\s*\(\s*(\d+)\s*\)/i.exec(line);
    if (mAtr) {
      customIndicators.push({
        varName: mAtr[1].trim().toLowerCase(),
        kind: 'atr',
        period: Math.max(2, Math.min(200, Number(mAtr[2]) || 14)),
      });
      continue;
    }
    const mVwap = /^([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*ta\.vwap(?:\s*\([^)]*\))?$/i.exec(line);
    if (mVwap) {
      customAssigns.set(mVwap[1].trim().toLowerCase(), 'vwap');
      continue;
    }
    const mBool = /^([a-zA-Z_][a-zA-Z0-9_]*)\s*:?=\s*(.+)$/.exec(line);
    if (mBool) {
      const k = mBool[1].trim().toLowerCase();
      if (!skipBoolKeys.has(k)) {
        customAssigns.set(k, mBool[2].trim());
      }
    }
  }

  // Expand intermediate variable aliases up to 3 hops so multi-variable PineScript strategies resolve naturally
  const expandAliases = (expr: string): string => {
    let cur = expr;
    for (let pass = 0; pass < 3; pass++) {
      let changed = false;
      for (const [k, v] of customAssigns.entries()) {
        if (k === 'longcond' || k === 'shortcond' || k === 'longcondition' || k === 'shortcondition') continue;
        if (v.toLowerCase().includes('input.')) continue;
        const re = new RegExp(`\\b${k}\\b`, 'gi');
        if (re.test(cur)) {
          cur = cur.replace(re, `(${v})`);
          changed = true;
        }
      }
      if (!changed) break;
    }
    return cur;
  };

  let longExpr =
    customAssigns.get('longcond') ||
    customAssigns.get('longcondition') ||
    customAssigns.get('long_cond') ||
    customAssigns.get('longsignal') ||
    customAssigns.get('golong') ||
    customAssigns.get('buysignal') ||
    '';
  let shortExpr =
    customAssigns.get('shortcond') ||
    customAssigns.get('shortcondition') ||
    customAssigns.get('short_cond') ||
    customAssigns.get('shortsignal') ||
    customAssigns.get('goshort') ||
    customAssigns.get('sellsignal') ||
    '';

  if (!longExpr || !shortExpr) {
    for (let i = 0; i < rawLines.length; i++) {
      const l = rawLines[i];
      if (/strategy\.entry\s*\([^)]*strategy\.long/i.test(l)) {
        const inlineIf = /if\s+(.+?)\s+strategy\.entry/i.exec(l);
        if (inlineIf && !longExpr) {
          longExpr = inlineIf[1].trim();
        } else if (i > 0 && !longExpr) {
          const prevIf = /^if\s*\(?(.+?)\)?$/i.exec(rawLines[i - 1]);
          if (prevIf) {
            const refKey = prevIf[1].trim().toLowerCase();
            longExpr = customAssigns.get(refKey) || prevIf[1].trim();
          }
        }
      }
      if (/strategy\.entry\s*\([^)]*strategy\.short/i.test(l)) {
        const inlineIf = /if\s+(.+?)\s+strategy\.entry/i.exec(l);
        if (inlineIf && !shortExpr) {
          shortExpr = inlineIf[1].trim();
        } else if (i > 0 && !shortExpr) {
          const prevIf = /^if\s*\(?(.+?)\)?$/i.exec(rawLines[i - 1]);
          if (prevIf) {
            const refKey = prevIf[1].trim().toLowerCase();
            shortExpr = customAssigns.get(refKey) || prevIf[1].trim();
          }
        }
      }
    }
  }

  if (longExpr && customAssigns.has(longExpr.toLowerCase())) {
    longExpr = customAssigns.get(longExpr.toLowerCase()) || longExpr;
  }
  if (shortExpr && customAssigns.has(shortExpr.toLowerCase())) {
    shortExpr = customAssigns.get(shortExpr.toLowerCase()) || shortExpr;
  }

  const splitTopAnd = (e: string) => {
    const expanded = expandAliases(e);
    if (!expanded || expanded.toLowerCase() === 'false') return [];
    return splitTopLevelKeyword(expanded, 'and').filter((s) => s.length > 0 && s.toLowerCase() !== 'false');
  };

  const longConditions = longExpr ? splitTopAnd(longExpr) : fallback?.longConditions || [];
  const shortConditions = shortExpr ? splitTopAnd(shortExpr) : fallback?.shortConditions || [];

  if (!pineCode.trim()) {
    warnings.push('Paste a PineScript v5 or v6 strategy script to run a backtest.');
  } else {
    if (longConditions.length === 0 && shortConditions.length === 0) {
      const meta = inspectPineV5V6Script(pineCode);
      if (!meta.isValid) {
        warnings.push('No strategy.entry(...) call detected.');
      }
    }
    if (stopLossPct === null && stopLossTicks === null) {
      warnings.push('No Stop Loss detected in PineScript (`stopLossTicks` or `stopLossPct`); using 0.60% safety SL.');
    }
    if (takeProfitPct === null && takeProfitTicks === null && tpTarget === 'NONE') {
      warnings.push('No Take Profit detected in PineScript (`takeProfitTicks` or `tpTarget`); using 1.40% default TP.');
    }
  }

  const maxLossM =
    /strategy\.risk\.max_intraday_loss\s*\(\s*(?:value\s*=\s*)?([0-9]+(?:\.[0-9]+)?)\s*(?:,\s*strategy\.(percent_of_equity|cash))?\s*\)/i.exec(
      pineCode,
    );
  const maxPosM =
    /strategy\.risk\.max_position_size\s*\(\s*(?:contracts\s*=\s*)?([0-9]+(?:\.[0-9]+)?)\s*\)/i.exec(pineCode);
  const maxFilledM =
    /strategy\.risk\.max_intraday_filled_orders\s*\(\s*(?:count\s*=\s*)?([0-9]+)\s*\)/i.exec(pineCode);
  const maxConsLossDaysM =
    /strategy\.risk\.max_cons_loss_days\s*\(\s*(?:count\s*=\s*)?([0-9]+)\s*\)/i.exec(pineCode);

  const riskRules: ParsedPineRiskRules = {
    maxIntradayLossDollars:
      maxLossM && (!maxLossM[2] || maxLossM[2].toLowerCase() === 'cash') ? Math.max(1, Number(maxLossM[1])) : null,
    maxIntradayLossPct:
      maxLossM && maxLossM[2]?.toLowerCase() === 'percent_of_equity' ? Math.max(0.1, Number(maxLossM[1])) : null,
    maxPositionSize: maxPosM ? Math.max(0.01, Number(maxPosM[1])) : null,
    maxIntradayFilledOrders: maxFilledM ? Math.max(1, Math.round(Number(maxFilledM[1]))) : null,
    maxConsLossDays: maxConsLossDaysM ? Math.max(1, Math.round(Number(maxConsLossDaysM[1]))) : null,
  };

  return {
    strategyTitle,
    longConditions,
    shortConditions,
    stopLossPct,
    takeProfitPct,
    stopLossTicks,
    takeProfitTicks,
    trailingStopTicks,
    breakevenTriggerTicks,
    exitEod,
    cooldownBars,
    maxTradesPerDay,
    tpTarget,
    parsedQty,
    riskRules,
    customIndicators,
    warnings,
    isValid: pineCode.trim().length > 0 && (longConditions.length > 0 || shortConditions.length > 0),
  };
}

export interface ExecutionStressConfig {
  spreadTicks: number;
  slippageTicks: number;
  commissionPerSide: number;
}

export function summarizeRunFromTrades(params: {
  id: string;
  name: string;
  mode: 'manual' | 'auto_pinescript';
  symbol: string;
  timeframe: OrderflowTimeframe;
  startDate: string;
  endDate: string;
  initialCapital: number;
  trades: BacktestTrade[];
  pineCode?: string;
  htfTimeframe?: OrderflowTimeframe | 'none';
  stressConfig?: ExecutionStressConfig;
  indicatorSeries?: ChartOverlaySeries[];
}): BacktestRunResult {
  const {
    id,
    name,
    mode,
    symbol,
    timeframe,
    startDate,
    endDate,
    initialCapital,
    trades,
    pineCode,
    htfTimeframe,
    stressConfig,
    indicatorSeries,
  } = params;
  const sorted = [...trades].sort((a, b) => a.exitTime - b.exitTime);

  let equity = initialCapital;
  let peak = initialCapital;
  let maxDd = 0;
  let grossWin = 0;
  let grossLoss = 0;
  let wins = 0;
  let qtySum = 0;
  let slTicksSum = 0;
  let slTicksCount = 0;
  let tpTicksSum = 0;
  let tpTicksCount = 0;
  const rets: number[] = [];

  const equityCurve: BacktestRunResult['equityCurve'] = [
    {
      time: sorted.length ? sorted[0].entryTime : Date.parse(`${startDate}T00:00:00Z`) || Date.now(),
      equity: initialCapital,
      drawdownPct: 0,
    },
  ];

  for (const t of sorted) {
    const prevEq = Math.max(equity, 1);
    equity += t.pnlDollars;
    if (equity > peak) peak = equity;
    const ddPct = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
    if (ddPct > maxDd) maxDd = ddPct;
    equityCurve.push({
      time: t.exitTime,
      equity: Number(equity.toFixed(2)),
      drawdownPct: Number(ddPct.toFixed(2)),
    });
    if (t.pnlDollars > 0) {
      wins += 1;
      grossWin += t.pnlDollars;
    } else if (t.pnlDollars < 0) {
      grossLoss += Math.abs(t.pnlDollars);
    }
    qtySum += Math.max(0, t.qty || 1);
    if (typeof t.slTicks === 'number' && Number.isFinite(t.slTicks) && t.slTicks > 0) {
      slTicksSum += t.slTicks;
      slTicksCount += 1;
    }
    if (typeof t.tpTicks === 'number' && Number.isFinite(t.tpTicks) && t.tpTicks > 0) {
      tpTicksSum += t.tpTicks;
      tpTicksCount += 1;
    }
    rets.push(t.pnlDollars / prevEq);
  }

  const totalTrades = sorted.length;
  const netPnl = equity - initialCapital;
  const returnPct = initialCapital > 0 ? (netPnl / initialCapital) * 100 : 0;
  const winRatePct = totalTrades > 0 ? (wins / totalTrades) * 100 : 0;
  const profitFactor = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 9.99 : 0;
  const expectancyDollars = totalTrades > 0 ? netPnl / totalTrades : 0;
  const avgWin = wins > 0 ? grossWin / wins : 0;
  const losses = totalTrades - wins;
  const avgLoss = losses > 0 ? grossLoss / losses : 0;

  const startMs = Date.parse(`${startDate}T00:00:00Z`) || (sorted[0]?.entryTime ?? Date.now());
  const endMs = Date.parse(`${endDate}T23:59:59Z`) || (sorted[sorted.length - 1]?.exitTime ?? Date.now());
  const spanDays = Math.max(1, (endMs - startMs) / 86_400_000);
  const monthsSpan = Math.max(spanDays / 30.4375, 1 / 30.4375);
  const avgTradesPerMonth = totalTrades > 0 ? totalTrades / monthsSpan : 0;

  const avgTradeSize = totalTrades > 0 ? qtySum / totalTrades : 0;
  const avgTpTicks = tpTicksCount > 0 ? Number((tpTicksSum / tpTicksCount).toFixed(1)) : null;
  const avgSlTicks = slTicksCount > 0 ? Number((slTicksSum / slTicksCount).toFixed(1)) : null;
  const rewardRiskRatio =
    avgTpTicks !== null && avgSlTicks !== null && avgSlTicks > 0 ? Number((avgTpTicks / avgSlTicks).toFixed(2)) : null;
  const realizedPayoffRatio = avgLoss > 0 ? Number((avgWin / avgLoss).toFixed(2)) : avgWin > 0 ? 9.99 : null;

  let sharpeRatio = 0;
  let sortinoRatio = 0;
  if (rets.length >= 2) {
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const std = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
    const downDiffs = rets.filter((r) => r < 0);
    const downStd = downDiffs.length
      ? Math.sqrt(downDiffs.reduce((a, b) => a + b ** 2, 0) / rets.length)
      : std * 0.6;
    const scale = Math.sqrt(Math.max(rets.length, 1));
    sharpeRatio = std > 1e-8 ? (mean / std) * scale : 0;
    sortinoRatio = downStd > 1e-8 ? (mean / downStd) * scale : 0;
  }

  return {
    id,
    name,
    mode,
    symbol,
    timeframe,
    startDate,
    endDate,
    createdAt: Date.now(),
    initialCapital,
    finalEquity: Number(equity.toFixed(2)),
    netPnl: Number(netPnl.toFixed(2)),
    returnPct: Number(returnPct.toFixed(2)),
    winRatePct: Number(winRatePct.toFixed(1)),
    profitFactor: Number(Math.min(profitFactor, 99.99).toFixed(2)),
    maxDrawdownPct: Number(maxDd.toFixed(2)),
    sharpeRatio: Number(sharpeRatio.toFixed(2)),
    sortinoRatio: Number(sortinoRatio.toFixed(2)),
    expectancyDollars: Number(expectancyDollars.toFixed(2)),
    totalTrades,
    avgTradesPerMonth: Number(avgTradesPerMonth.toFixed(1)),
    avgPnlPerTrade: Number(expectancyDollars.toFixed(2)),
    avgTradeSize: Number(avgTradeSize.toFixed(2)),
    avgTpTicks,
    avgSlTicks,
    rewardRiskRatio,
    realizedPayoffRatio,
    grossProfit: Number(grossWin.toFixed(2)),
    grossLoss: Number(grossLoss.toFixed(2)),
    avgWin: Number(avgWin.toFixed(2)),
    avgLoss: Number(avgLoss.toFixed(2)),
    pineCode,
    htfTimeframe,
    stressConfig,
    trades: sorted,
    equityCurve,
    indicatorSeries,
  };
}

const HTF_MS_MAP: Partial<Record<OrderflowTimeframe, number>> = {
  '15m': 900_000,
  '30m': 1_800_000,
  '1h': 3_600_000,
  '4h': 14_400_000,
  '1d': 86_400_000,
};

interface HtfBarMetrics {
  bias: 'BULL' | 'BEAR' | 'NEUTRAL';
  close: number;
  ema9: number;
  ema21: number;
}

function computeCompletedHtfBiasMap(
  candles: OrderflowCandle[],
  htf: OrderflowTimeframe | 'none' | undefined,
): Map<number, HtfBarMetrics> {
  const biasByBarTs = new Map<number, HtfBarMetrics>();
  const resolvedHtf: OrderflowTimeframe = htf && htf !== 'none' ? htf : '1h';
  if (candles.length === 0) return biasByBarTs;
  const stepMs = HTF_MS_MAP[resolvedHtf] ?? 3_600_000;

  const buckets = new Map<number, { t: number; endT: number; o: number; c: number }>();
  for (const c of candles) {
    const bt = Math.floor(c.t / stepMs) * stepMs;
    const prev = buckets.get(bt);
    if (!prev) {
      buckets.set(bt, { t: bt, endT: bt + stepMs - 1, o: c.o, c: c.c });
    } else {
      prev.c = c.c;
    }
  }
  const htfBars = Array.from(buckets.values()).sort((a, b) => a.t - b.t);
  let htfEma9 = htfBars[0]?.c ?? 0;
  let htfEma21 = htfBars[0]?.c ?? 0;
  const barBiases: Array<{ endT: number; metrics: HtfBarMetrics }> = [];
  for (let i = 0; i < htfBars.length; i++) {
    const hb = htfBars[i];
    htfEma9 = hb.c * (2 / 10) + htfEma9 * (1 - 2 / 10);
    htfEma21 = hb.c * (2 / 22) + htfEma21 * (1 - 2 / 22);
    const bias: 'BULL' | 'BEAR' | 'NEUTRAL' =
      i < 2 ? 'NEUTRAL' : htfEma9 >= htfEma21 && hb.c >= htfEma21 ? 'BULL' : htfEma9 <= htfEma21 && hb.c <= htfEma21 ? 'BEAR' : 'NEUTRAL';
    barBiases.push({
      endT: hb.endT,
      metrics: {
        bias,
        close: hb.c,
        ema9: htfEma9,
        ema21: htfEma21,
      },
    });
  }

  let hIdx = -1;
  for (const c of candles) {
    while (hIdx + 1 < barBiases.length && barBiases[hIdx + 1].endT < c.t) {
      hIdx += 1;
    }
    biasByBarTs.set(
      c.t,
      hIdx >= 0
        ? barBiases[hIdx].metrics
        : { bias: 'NEUTRAL', close: candles[0].c, ema9: candles[0].c, ema21: candles[0].c },
    );
  }
  return biasByBarTs;
}

function computeRollingVolumeStructure(windowBars: OrderflowCandle[], refClose: number) {
  if (!windowBars.length) {
    return {
      poc: refClose,
      vah: refClose,
      val: refClose,
      hvnAbove: refClose,
      hvnBelow: refClose,
      lvnAbove: refClose,
      lvnBelow: refClose,
    };
  }
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  for (const b of windowBars) {
    lo = Math.min(lo, b.l);
    hi = Math.max(hi, b.h);
  }
  const span = Math.max(hi - lo, refClose * 0.001, 1e-4);
  const binCount = 48;
  const step = span / binCount;
  const bins = new Float64Array(binCount);
  for (const b of windowBars) {
    if (b.levels.length > 0) {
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

  // 70% Value Area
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

  const poc = lo + (pocIdx + 0.5) * step;
  const val = lo + (vaLo + 0.5) * step;
  const vah = lo + (vaHi + 0.5) * step;
  const avgV = sumV / binCount;

  // Detect nearest structural HVN & LVN above & below current close
  const hvnPrices: number[] = [];
  const lvnPrices: number[] = [];
  for (let i = 1; i < binCount - 1; i++) {
    const p = lo + (i + 0.5) * step;
    if (bins[i] >= bins[i - 1] && bins[i] >= bins[i + 1] && bins[i] >= Math.max(maxV * 0.55, avgV * 1.25)) {
      hvnPrices.push(p);
    } else if (bins[i] <= bins[i - 1] && bins[i] <= bins[i + 1] && bins[i] <= avgV * 0.72) {
      lvnPrices.push(p);
    }
  }

  const hvnAboveList = hvnPrices.filter((p) => p > refClose + step * 0.5).sort((a, b) => a - b);
  const hvnBelowList = hvnPrices.filter((p) => p < refClose - step * 0.5).sort((a, b) => b - a);
  const lvnAboveList = lvnPrices.filter((p) => p > refClose + step * 0.5).sort((a, b) => a - b);
  const lvnBelowList = lvnPrices.filter((p) => p < refClose - step * 0.5).sort((a, b) => b - a);

  return {
    poc,
    vah,
    val,
    hvnAbove: hvnAboveList[0] ?? vah,
    hvnBelow: hvnBelowList[0] ?? val,
    lvnAbove: lvnAboveList[0] ?? hi,
    lvnBelow: lvnBelowList[0] ?? lo,
  };
}

export function runPineScriptAutoBacktest(params: {
  runName?: string;
  symbol: string;
  timeframe: OrderflowTimeframe;
  startDate: string;
  endDate: string;
  candles: OrderflowCandle[];
  greeksTimeline: HistoricalGreekProfile[];
  intradayGexFrames?: GexZoneFrame[];
  pineCode: string;
  qty: number;
  pointMultiplier: number;
  initialCapital: number;
  htfTimeframe?: OrderflowTimeframe | 'none';
  stressConfig?: ExecutionStressConfig;
  fillAssumption?: FillAssumption;
  slScale?: number;
  tpScale?: number;
  trailingStopTicksOverride?: number | null;
  breakevenTriggerTicksOverride?: number | null;
  exitEodOverride?: boolean | null;
  cooldownBarsOverride?: number | null;
  maxTradesPerDayOverride?: number | null;
}): { result: BacktestRunResult; markers: BacktestChartMarker[]; parsed: ParsedPineRules; debugBars: SignalDebugBar[] } {
  const {
    runName,
    symbol,
    timeframe,
    startDate,
    endDate,
    candles,
    greeksTimeline,
    intradayGexFrames,
    pineCode,
    qty,
    pointMultiplier,
    initialCapital,
    htfTimeframe = 'none',
    stressConfig = { spreadTicks: 0, slippageTicks: 0, commissionPerSide: 0 },
    fillAssumption = 'conservative',
    slScale = 1,
    tpScale = 1,
    trailingStopTicksOverride,
    breakevenTriggerTicksOverride,
    exitEodOverride,
    cooldownBarsOverride,
    maxTradesPerDayOverride,
  } = params;

  const parsed = extractRulesFromPineCode(pineCode);
  const pineExec = runPineV5V6Backtest({
    symbol,
    timeframe,
    startDate,
    endDate,
    candles,
    pointMultiplier,
    pineCode,
    greeksLookup: (ts) => resolveGreekProfileAtTimestamp(ts, greeksTimeline, intradayGexFrames),
  });
  if (pineExec.meta.isValid) {
    const resolvedTitle = (runName && runName.trim()) || pineExec.meta.strategyTitle;
    const effCapital = pineExec.meta.initialCapital > 0 ? pineExec.meta.initialCapital : initialCapital;
    const result = summarizeRunFromTrades({
      id: `auto_${Date.now()}`,
      name: `${resolvedTitle} (v${pineExec.meta.pineVersion})`,
      mode: 'auto_pinescript',
      symbol,
      timeframe,
      startDate,
      endDate,
      initialCapital: effCapital,
      trades: pineExec.trades,
      pineCode,
      htfTimeframe: 'none',
      stressConfig: {
        spreadTicks: 0,
        slippageTicks: pineExec.meta.slippageTicks,
        commissionPerSide: pineExec.meta.commissionValue,
      },
      indicatorSeries: pineExec.indicatorSeries,
    });
    return {
      result,
      markers: pineExec.markers,
      parsed: {
        ...parsed,
        strategyTitle: pineExec.meta.strategyTitle,
        parsedQty: pineExec.meta.defaultQtyValue,
        isValid: true,
        warnings: pineExec.meta.warnings,
      },
      debugBars: [],
    };
  }

  const resolvedName = (runName && runName.trim()) || parsed.strategyTitle;
  const rawQty = parsed.parsedQty !== null ? parsed.parsedQty : qty;
  const activeQty =
    parsed.riskRules.maxPositionSize !== null ? Math.min(rawQty, parsed.riskRules.maxPositionSize) : rawQty;
  const tickSize = getTickSize(symbol);
  const adversePerSidePts = (Math.max(0, stressConfig.spreadTicks) * 0.5 + Math.max(0, stressConfig.slippageTicks)) * tickSize;
  const roundTripComm = Math.max(0, stressConfig.commissionPerSide) * activeQty * 2;
  const htfBiasMap = computeCompletedHtfBiasMap(candles, htfTimeframe);
  const trades: BacktestTrade[] = [];
  const markers: BacktestChartMarker[] = [];
  const debugBars: SignalDebugBar[] = [];

  const effTrailTicks =
    trailingStopTicksOverride !== undefined ? trailingStopTicksOverride : parsed.trailingStopTicks;
  const effBeTicks =
    breakevenTriggerTicksOverride !== undefined ? breakevenTriggerTicksOverride : parsed.breakevenTriggerTicks;
  const effExitEod =
    exitEodOverride !== undefined && exitEodOverride !== null ? exitEodOverride : parsed.exitEod;
  const effCooldownBars =
    cooldownBarsOverride !== undefined && cooldownBarsOverride !== null ? cooldownBarsOverride : parsed.cooldownBars;
  const effMaxTradesPerDay =
    maxTradesPerDayOverride !== undefined && maxTradesPerDayOverride !== null
      ? maxTradesPerDayOverride
      : parsed.maxTradesPerDay;

  if (candles.length < 3 || !parsed.isValid) {
    return {
      result: summarizeRunFromTrades({
        id: `auto_${Date.now()}`,
        name: resolvedName,
        mode: 'auto_pinescript',
        symbol,
        timeframe,
        startDate,
        endDate,
        initialCapital,
        trades,
        pineCode,
        htfTimeframe,
        stressConfig,
      }),
      markers,
      parsed,
      debugBars,
    };
  }

  const hasExplicitAbsFlags = candles.some((bar) => bar.levels.some((lv) => lv.absorption !== null));

  let ema9 = candles[0].c;
  let ema21 = candles[0].c;
  let ema50 = candles[0].c;
  let prevClose = candles[0].c;
  let prevVwap = candles[0].c;
  let prevBarDelta = 0;
  let avgGain = 0;
  let avgLoss = 0;
  let atr14 = Math.max(candles[0].h - candles[0].l, tickSize);
  let cvd = 0;
  let curDay = '';
  let cumV = 0;
  let cumPV = 0;
  let sessionStartIdx = 0;
  let lastExitBarIdx = -999;
  const tradesPerDayMap = new Map<string, number>();
  let runningEquity = initialCapital;
  let riskCurDay = '';
  let dayStartEquity = initialCapital;
  let dayRealizedPnl = 0;
  let dayFilledOrders = 0;
  let consLossDays = 0;
  let runHaltedByRisk = false;

  const closeHistory: number[] = [];
  const highHistory: number[] = [];
  const lowHistory: number[] = [];
  const volHistory: number[] = [];
  const customEmaState: Record<string, number> = {};
  const customAtrState: Record<string, number> = {};
  const customRsiState: Record<string, { gain: number; loss: number }> = {};
  let prevCustom: Record<string, number> = {};

  // Detect built-in series referenced by Pine rules so we can emit clean overlay/sub-pane plots
  const allRulesText = [...parsed.longConditions, ...parsed.shortConditions].join(' ').toLowerCase();
  const customPalette = ['#38bdf8', '#f59e0b', '#a855f7', '#ec4899', '#22d3ee', '#fb923c'];
  const customSeriesMap = new Map<string, ChartOverlaySeries>();
  parsed.customIndicators.forEach((ci, idx) => {
    customSeriesMap.set(ci.varName, {
      id: `pine_${ci.varName}`,
      label: `${ci.varName} (${ci.kind.toUpperCase()} ${ci.period})`,
      color: customPalette[idx % customPalette.length],
      pane: ci.kind === 'rsi' || ci.kind === 'atr' ? 'sub' : 'overlay',
      style: ci.kind === 'highest' || ci.kind === 'lowest' ? 'dashed' : 'solid',
      points: [],
    });
  });

  const builtinSpecs: Array<{ id: string; re: RegExp; label: string; color: string; pane: 'overlay' | 'sub'; style?: 'solid' | 'dashed' }> = [
    { id: 'ema9', re: /\bema_?9\b/, label: 'EMA 9', color: '#38bdf8', pane: 'overlay' },
    { id: 'ema21', re: /\bema_?21\b/, label: 'EMA 21', color: '#f59e0b', pane: 'overlay' },
    { id: 'ema50', re: /\bema_?50\b/, label: 'EMA 50', color: '#c084fc', pane: 'overlay' },
    { id: 'sma20', re: /\bsma_?20\b/, label: 'SMA 20', color: '#2dd4bf', pane: 'overlay', style: 'dashed' },
    { id: 'sma50', re: /\bsma_?50\b/, label: 'SMA 50', color: '#fb7185', pane: 'overlay', style: 'dashed' },
    { id: 'vwap', re: /\b(?:ta\.)?vwap\b/, label: 'VWAP', color: '#facc15', pane: 'overlay' },
    { id: 'rsi14', re: /\brsi(?:14|_14)?\b/, label: 'RSI 14', color: '#a78bfa', pane: 'sub' },
    { id: 'atr14', re: /\batr(?:14|_14)?\b/, label: 'ATR 14', color: '#34d399', pane: 'sub' },
  ];
  const builtinSeriesMap = new Map<string, ChartOverlaySeries>();
  for (const spec of builtinSpecs) {
    if (spec.re.test(allRulesText) && !customSeriesMap.has(spec.id)) {
      builtinSeriesMap.set(spec.id, {
        id: `builtin_${spec.id}`,
        label: spec.label,
        color: spec.color,
        pane: spec.pane,
        style: spec.style,
        points: [],
      });
    }
  }

  interface OpenBacktestPos {
    tradeId: string;
    side: 'LONG' | 'SHORT';
    entryTime: number;
    entryPrice: number;
    slDist: number;
    tpDist: number;
    slStopPrice: number | null;
    tpTargetPrice: number | null;
    trailDist: number;
    beTriggerDist: number;
    beActivated: boolean;
    trailedBeyondBe: boolean;
    slTicks: number;
    tpTicks: number;
    maePoints: number;
    mfePoints: number;
    netGex: number | null;
    netDex: number | null;
    delta: number;
    entryContext: TradeSnapshotContext;
  }

  let openPos: OpenBacktestPos | null = null;

  const finalizeExit = (
    pos: OpenBacktestPos,
    rawExitPx: number,
    exitTime: number,
    reason: BacktestTrade['reason'],
    barIdx: number,
    exitCtx?: TradeSnapshotContext,
  ) => {
    const filledExit = pos.side === 'LONG' ? rawExitPx - adversePerSidePts : rawExitPx + adversePerSidePts;
    const pts = pos.side === 'LONG' ? filledExit - pos.entryPrice : pos.entryPrice - filledExit;
    const dollars = pts * activeQty * pointMultiplier - roundTripComm;
    trades.push({
      id: pos.tradeId,
      side: pos.side,
      qty: activeQty,
      entryTime: pos.entryTime,
      exitTime,
      entryPrice: Number(pos.entryPrice.toFixed(2)),
      exitPrice: Number(filledExit.toFixed(2)),
      pnlPoints: Number(pts.toFixed(2)),
      pnlDollars: Number(dollars.toFixed(2)),
      returnPct: Number(((dollars / Math.max(initialCapital, 1)) * 100).toFixed(2)),
      slTicks: pos.slTicks,
      tpTicks: pos.tpTicks,
      tickSize,
      reason,
      netGexAtEntry: pos.netGex,
      netDexAtEntry: pos.netDex,
      deltaAtEntry: pos.delta,
      maePoints: Number(pos.maePoints.toFixed(2)),
      mfePoints: Number(pos.mfePoints.toFixed(2)),
      commissionPaid: Number(roundTripComm.toFixed(2)),
      slippagePoints: Number((adversePerSidePts * 2).toFixed(2)),
      entryContext: pos.entryContext,
      exitContext: exitCtx,
    });
    runningEquity += dollars;
    dayRealizedPnl += dollars;
    dayFilledOrders += 1;
    markers.push({ time: exitTime, price: filledExit, side: 'EXIT', label: reason, tradeId: pos.tradeId });
    lastExitBarIdx = barIdx;
  };

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const dayKey = getFuturesSessionDayKey(c.t);

    // Optional EOD session closeout before rolling into new day
    if (effExitEod && openPos && curDay && dayKey !== curDay && i > 0) {
      const prevBar = candles[i - 1];
      finalizeExit(openPos, prevBar.c, prevBar.t, 'EOD', i - 1);
      openPos = null;
    }

    if (dayKey !== riskCurDay) {
      if (riskCurDay) {
        if (dayRealizedPnl < 0) {
          consLossDays += 1;
          if (parsed.riskRules.maxConsLossDays !== null && consLossDays >= parsed.riskRules.maxConsLossDays) {
            runHaltedByRisk = true;
          }
        } else if (dayRealizedPnl > 0) {
          consLossDays = 0;
        }
      }
      riskCurDay = dayKey;
      dayStartEquity = runningEquity;
      dayRealizedPnl = 0;
      dayFilledOrders = 0;
    }

    closeHistory.push(c.c);
    highHistory.push(c.h);
    lowHistory.push(c.l);
    volHistory.push(Math.max(c.v, 0));
    const avgVolSlice = volHistory.slice(-20);
    const avgVolume = avgVolSlice.reduce((a, b) => a + b, 0) / Math.max(avgVolSlice.length, 1);

    const prevEma9 = ema9;
    const prevEma21 = ema21;
    ema9 = c.c * (2 / 10) + ema9 * (1 - 2 / 10);
    ema21 = c.c * (2 / 22) + ema21 * (1 - 2 / 22);
    ema50 = c.c * (2 / 51) + ema50 * (1 - 2 / 51);

    const smaSlice20 = closeHistory.slice(-20);
    const sma20 = smaSlice20.reduce((a, b) => a + b, 0) / smaSlice20.length;
    const smaSlice50 = closeHistory.slice(-50);
    const sma50 = smaSlice50.reduce((a, b) => a + b, 0) / smaSlice50.length;

    const highSlice20 = highHistory.slice(-20);
    const lowSlice20 = lowHistory.slice(-20);
    const highest20 = Math.max(...highSlice20);
    const lowest20 = Math.min(...lowSlice20);

    const tr =
      i > 0
        ? Math.max(c.h - c.l, Math.abs(c.h - candles[i - 1].c), Math.abs(c.l - candles[i - 1].c))
        : Math.max(c.h - c.l, tickSize);
    atr14 = i === 0 ? tr : (atr14 * 13 + tr) / 14;

    if (i > 0) {
      const diff = c.c - candles[i - 1].c;
      const g = Math.max(diff, 0);
      const l = Math.max(-diff, 0);
      avgGain = (avgGain * 13 + g) / 14;
      avgLoss = (avgLoss * 13 + l) / 14;
    }
    const rs = avgLoss > 1e-8 ? avgGain / avgLoss : 10;
    const rsi14 = 100 - 100 / (1 + rs);

    const curCustom: Record<string, number> = {};
    for (const ci of parsed.customIndicators) {
      if (ci.kind === 'ema') {
        const k = 2 / (ci.period + 1);
        const prevVal = ci.varName in customEmaState ? customEmaState[ci.varName] : c.c;
        const nextVal = c.c * k + prevVal * (1 - k);
        customEmaState[ci.varName] = nextVal;
        curCustom[ci.varName] = nextVal;
      } else if (ci.kind === 'sma') {
        const sl = closeHistory.slice(-ci.period);
        curCustom[ci.varName] = sl.reduce((a, b) => a + b, 0) / sl.length;
      } else if (ci.kind === 'rsi') {
        const st = customRsiState[ci.varName] || { gain: 0, loss: 0 };
        if (i > 0) {
          const diff = c.c - candles[i - 1].c;
          st.gain = (st.gain * (ci.period - 1) + Math.max(diff, 0)) / ci.period;
          st.loss = (st.loss * (ci.period - 1) + Math.max(-diff, 0)) / ci.period;
        }
        customRsiState[ci.varName] = st;
        const crs = st.loss > 1e-8 ? st.gain / st.loss : 10;
        curCustom[ci.varName] = 100 - 100 / (1 + crs);
      } else if (ci.kind === 'atr') {
        const prevA = ci.varName in customAtrState ? customAtrState[ci.varName] : tr;
        const nextA = ci.varName in customAtrState ? (prevA * (ci.period - 1) + tr) / ci.period : tr;
        customAtrState[ci.varName] = nextA;
        curCustom[ci.varName] = nextA;
      } else if (ci.kind === 'highest') {
        const srcArr = ci.source === 'close' ? closeHistory : ci.source === 'low' ? lowHistory : highHistory;
        curCustom[ci.varName] = Math.max(...srcArr.slice(-ci.period));
      } else if (ci.kind === 'lowest') {
        const srcArr = ci.source === 'close' ? closeHistory : ci.source === 'high' ? highHistory : lowHistory;
        curCustom[ci.varName] = Math.min(...srcArr.slice(-ci.period));
      }
      const cSeries = customSeriesMap.get(ci.varName);
      if (cSeries && Number.isFinite(curCustom[ci.varName])) {
        cSeries.points.push({ t: c.t, v: Number(curCustom[ci.varName].toFixed(2)) });
      }
    }

    if (dayKey !== curDay && timeframe !== '1d' && timeframe !== '1w' && timeframe !== '1M') {
      curDay = dayKey;
      cumV = 0;
      cumPV = 0;
      sessionStartIdx = i;
    } else if (!curDay) {
      curDay = dayKey;
    }
    const tp = (c.h + c.l + c.c) / 3;
    cumV += Math.max(c.v, 1);
    cumPV += tp * Math.max(c.v, 1);
    const vwap = cumV > 0 ? cumPV / cumV : c.c;

    const bVals: Record<string, number> = { ema9, ema21, ema50, sma20, sma50, vwap, rsi14, atr14 };
    for (const [bId, bSeries] of builtinSeriesMap.entries()) {
      const val = bVals[bId];
      if (Number.isFinite(val)) {
        bSeries.points.push({ t: c.t, v: Number(val.toFixed(2)) });
      }
    }

    const barDelta = c.delta !== 0 ? c.delta : c.c >= c.o ? c.v * 0.2 : -c.v * 0.2;
    cvd += barDelta;

    const barRange = Math.max(c.h - c.l, tickSize);
    const lowerWick = Math.max(0, Math.min(c.o, c.c) - c.l);
    const upperWick = Math.max(0, c.h - Math.max(c.o, c.c));

    // Orderflow Absorption
    const explicitBuyAbs = c.levels.some((l) => l.absorption === 'BID_ABSORPTION');
    const explicitSellAbs = c.levels.some((l) => l.absorption === 'ASK_ABSORPTION');
    const derivedBuyAbs =
      !hasExplicitAbsFlags &&
      c.v >= avgVolume * 0.9 &&
      ((lowerWick >= barRange * 0.3 && c.c >= c.o - barRange * 0.15) || (barDelta < 0 && c.c > c.o));
    const derivedSellAbs =
      !hasExplicitAbsFlags &&
      c.v >= avgVolume * 0.9 &&
      ((upperWick >= barRange * 0.3 && c.c <= c.o + barRange * 0.15) || (barDelta > 0 && c.c < c.o));
    const absBuy = explicitBuyAbs || derivedBuyAbs;
    const absSell = explicitSellAbs || derivedSellAbs;

    // Session Volume Profile (POC, VAH, VAL, HVN, LVN) built up through previous/current session bars without future peeking
    const vpSliceStart = timeframe === '1d' || timeframe === '1w' || timeframe === '1M' ? Math.max(0, i - 36) : Math.max(sessionStartIdx, i - 64);
    const vpSlice = candles.slice(Math.max(0, vpSliceStart), i);
    const vpStruct = computeRollingVolumeStructure(vpSlice.length >= 2 ? vpSlice : candles.slice(Math.max(0, i - 12), i + 1), c.c);
    const pocTol = Math.max(tickSize * 4, c.c * 0.0008, barRange * 0.35);
    const pocRejectionLong =
      c.l <= vpStruct.poc + pocTol &&
      c.c > vpStruct.poc &&
      (lowerWick >= barRange * 0.25 || c.c >= c.o);
    const pocRejectionShort =
      c.h >= vpStruct.poc - pocTol &&
      c.c < vpStruct.poc &&
      (upperWick >= barRange * 0.25 || c.c <= c.o);
    const valRejectionLong =
      c.l <= vpStruct.val + pocTol &&
      c.c > vpStruct.val &&
      (lowerWick >= barRange * 0.22 || c.c >= c.o);
    const vahRejectionShort =
      c.h >= vpStruct.vah - pocTol &&
      c.c < vpStruct.vah &&
      (upperWick >= barRange * 0.22 || c.c <= c.o);

    const greek = resolveGreekProfileAtTimestamp(c.T || c.t, greeksTimeline, intradayGexFrames);

    const barSnapshot: TradeSnapshotContext = {
      poc: Number(vpStruct.poc.toFixed(2)),
      vah: Number(vpStruct.vah.toFixed(2)),
      val: Number(vpStruct.val.toFixed(2)),
      vwap: Number(vwap.toFixed(2)),
      delta: Math.round(barDelta),
      cvd: Math.round(cvd),
      ema9: Number(ema9.toFixed(2)),
      ema21: Number(ema21.toFixed(2)),
      rsi14: Number(rsi14.toFixed(1)),
      callWall: greek?.call_wall_nq ?? null,
      putWall: greek?.put_wall_nq ?? null,
      gammaFlip: greek?.gamma_flip_nq ?? null,
    };

    // 1) Evaluate SL / TP exits FIRST against current bar OHLC using pre-bar stop/target prices (zero intrabar lookahead)
    if (openPos) {
      const barFav =
        openPos.side === 'LONG' ? Math.max(0, c.h - openPos.entryPrice) : Math.max(0, openPos.entryPrice - c.l);
      const barAdv =
        openPos.side === 'LONG' ? Math.max(0, openPos.entryPrice - c.l) : Math.max(0, c.h - openPos.entryPrice);
      const slLabel: BacktestTrade['reason'] = openPos.trailedBeyondBe ? 'TRAIL' : openPos.beActivated ? 'BE' : 'SL';

      let exitReason: BacktestTrade['reason'] | null = null;
      let exitPx = c.c;
      const bullishBar = c.c >= c.o;

      if (openPos.side === 'LONG') {
        const hitSl = openPos.slStopPrice !== null && c.l <= openPos.slStopPrice;
        const hitTp = openPos.tpTargetPrice !== null && c.h >= openPos.tpTargetPrice;
        if (hitSl && hitTp) {
          const takeTp =
            fillAssumption === 'optimistic' ? true : fillAssumption === 'polarity' ? !bullishBar : false;
          if (takeTp) {
            exitReason = 'TP';
            exitPx = openPos.tpTargetPrice!;
          } else {
            exitReason = slLabel;
            exitPx = openPos.slStopPrice!;
          }
        } else if (hitSl) {
          exitReason = slLabel;
          exitPx = openPos.slStopPrice!;
        } else if (hitTp) {
          exitReason = 'TP';
          exitPx = openPos.tpTargetPrice!;
        }
      } else {
        const hitSl = openPos.slStopPrice !== null && c.h >= openPos.slStopPrice;
        const hitTp = openPos.tpTargetPrice !== null && c.l <= openPos.tpTargetPrice;
        if (hitSl && hitTp) {
          const takeTp =
            fillAssumption === 'optimistic' ? true : fillAssumption === 'polarity' ? bullishBar : false;
          if (takeTp) {
            exitReason = 'TP';
            exitPx = openPos.tpTargetPrice!;
          } else {
            exitReason = slLabel;
            exitPx = openPos.slStopPrice!;
          }
        } else if (hitSl) {
          exitReason = slLabel;
          exitPx = openPos.slStopPrice!;
        } else if (hitTp) {
          exitReason = 'TP';
          exitPx = openPos.tpTargetPrice!;
        }
      }

      if (exitReason) {
        if (exitReason === 'TP') {
          openPos.mfePoints = Math.max(openPos.mfePoints, openPos.tpDist);
        } else {
          const slAdv =
            openPos.side === 'LONG'
              ? Math.max(0, openPos.entryPrice - exitPx)
              : Math.max(0, exitPx - openPos.entryPrice);
          openPos.maePoints = Math.max(openPos.maePoints, slAdv);
        }
        finalizeExit(openPos, exitPx, c.t, exitReason, i, barSnapshot);
        openPos = null;
      } else {
        // 2) Only after bar passes without closing, update MFE/MAE & advance Auto-BE / Trailing SL for subsequent bars
        openPos.mfePoints = Math.max(openPos.mfePoints, barFav);
        openPos.maePoints = Math.max(openPos.maePoints, barAdv);

        if (openPos.beTriggerDist > 0 && !openPos.beActivated && openPos.mfePoints >= openPos.beTriggerDist) {
          openPos.beActivated = true;
          const beStop =
            openPos.side === 'LONG' ? openPos.entryPrice + tickSize : openPos.entryPrice - tickSize;
          if (openPos.slStopPrice === null) openPos.slStopPrice = beStop;
          else if (openPos.side === 'LONG' && beStop > openPos.slStopPrice) openPos.slStopPrice = beStop;
          else if (openPos.side === 'SHORT' && beStop < openPos.slStopPrice) openPos.slStopPrice = beStop;
        }

        if (openPos.trailDist > 0) {
          if (openPos.side === 'LONG') {
            const trailCandidate = c.h - openPos.trailDist;
            if (openPos.slStopPrice === null || trailCandidate > openPos.slStopPrice) {
              if (trailCandidate > openPos.entryPrice) openPos.trailedBeyondBe = true;
              openPos.slStopPrice = trailCandidate;
            }
          } else {
            const trailCandidate = c.l + openPos.trailDist;
            if (openPos.slStopPrice === null || trailCandidate < openPos.slStopPrice) {
              if (trailCandidate < openPos.entryPrice) openPos.trailedBeyondBe = true;
              openPos.slStopPrice = trailCandidate;
            }
          }
        }
      }
    }

    if (i >= 5) {
      const cw = greek?.call_wall_nq ?? c.c * 1.02;
      const pw = greek?.put_wall_nq ?? c.c * 0.98;
      const gflip = greek?.gamma_flip_nq ?? c.c * 0.995;
      const wallTol = Math.max(c.c * 0.002, barRange * 0.4, tickSize * 6);
      const nearCw = greek?.call_wall_nq != null && c.l <= cw + wallTol && c.h >= cw - wallTol;
      const nearPw = greek?.put_wall_nq != null && c.l <= pw + wallTol && c.h >= pw - wallTol;
      const nearFlip = greek?.gamma_flip_nq != null && c.l <= gflip + wallTol && c.h >= gflip - wallTol;
      const gexBounceLong =
        greek?.put_wall_nq != null &&
        c.l <= pw + wallTol &&
        c.c > pw &&
        (c.c >= c.o || lowerWick >= barRange * 0.25);
      const gexFadeShort =
        greek?.call_wall_nq != null &&
        c.h >= cw - wallTol &&
        c.c < cw &&
        (c.c <= c.o || upperWick >= barRange * 0.25);
      const absAtWall = (absBuy || absSell) && (nearCw || nearPw || nearFlip);
      const nGex = greek?.net_gex ?? 0;

      const htfMeta = htfBiasMap.get(c.t) || { bias: 'NEUTRAL' as const, close: c.c, ema9: ema9, ema21: ema21 };

      const ctx: BarContext = {
        open: c.o,
        high: c.h,
        low: c.l,
        close: c.c,
        volume: c.v,
        avgVolume,
        tickSize,
        ema9,
        ema21,
        ema50,
        sma20,
        sma50,
        prevEma9,
        prevEma21,
        prevClose,
        prevVwap,
        rsi14,
        atr14,
        highest20,
        lowest20,
        htf_close: htfMeta.close,
        htf_ema9: htfMeta.ema9,
        htf_ema21: htfMeta.ema21,
        htf_bull: htfMeta.bias === 'BULL',
        htf_bear: htfMeta.bias === 'BEAR',
        htf_bias: htfMeta.bias === 'BULL' ? 1 : htfMeta.bias === 'BEAR' ? -1 : 0,
        vwap,
        poc: vpStruct.poc,
        vah: vpStruct.vah,
        val: vpStruct.val,
        hvn_above: vpStruct.hvnAbove,
        hvn_below: vpStruct.hvnBelow,
        lvn_above: vpStruct.lvnAbove,
        lvn_below: vpStruct.lvnBelow,
        poc_rejection_long: pocRejectionLong,
        poc_rejection_short: pocRejectionShort,
        vah_rejection_short: vahRejectionShort,
        val_rejection_long: valRejectionLong,
        delta: barDelta,
        cvd,
        absorption_buy: absBuy,
        absorption_sell: absSell,
        net_gex: nGex,
        net_dex: greek?.net_dex ?? 0,
        net_vanna: greek?.net_vanna ?? 0,
        net_charm: greek?.net_charm ?? 0,
        net_vega: greek?.net_vega ?? 0,
        net_theta: greek?.net_theta ?? 0,
        atm_delta: greek?.atm_delta ?? 0.5,
        iv_pct: greek?.iv_pct ?? 18,
        vix: greek?.vix ?? 18,
        call_wall: cw,
        put_wall: pw,
        gamma_flip: gflip,
        call_wall_dist: Math.abs(cw - c.c),
        put_wall_dist: Math.abs(c.c - pw),
        gamma_flip_dist: c.c - gflip,
        bar_delta: barDelta,
        cvd_slope: barDelta - prevBarDelta,
        near_cw: nearCw,
        near_pw: nearPw,
        near_flip: nearFlip,
        gex_bounce_long: gexBounceLong,
        gex_fade_short: gexFadeShort,
        abs_at_wall: absAtWall,
        positive_gex: nGex > 0,
        negative_gex: nGex < 0,
        above_flip: c.c > gflip,
        below_flip: c.c < gflip,
        custom: curCustom,
        prevCustom,
      };

      const htfBias = htfTimeframe !== 'none' ? htfMeta.bias : 'NEUTRAL';
      const allowLong = htfTimeframe === 'none' || htfBias === 'NEUTRAL' || htfBias === 'BULL';
      const allowShort = htfTimeframe === 'none' || htfBias === 'NEUTRAL' || htfBias === 'BEAR';

      const cooldownOk = i - lastExitBarIdx >= effCooldownBars;
      const dayTradesCount = tradesPerDayMap.get(dayKey) ?? 0;
      const maxTradesOk = effMaxTradesPerDay <= 0 || dayTradesCount < effMaxTradesPerDay;

      const intradayDollarsBreached =
        parsed.riskRules.maxIntradayLossDollars !== null && dayRealizedPnl <= -parsed.riskRules.maxIntradayLossDollars;
      const intradayPctBreached =
        parsed.riskRules.maxIntradayLossPct !== null &&
        dayRealizedPnl <= -(Math.max(dayStartEquity, 1) * parsed.riskRules.maxIntradayLossPct) / 100;
      const intradayOrdersBreached =
        parsed.riskRules.maxIntradayFilledOrders !== null && dayFilledOrders >= parsed.riskRules.maxIntradayFilledOrders;
      const riskAllowed = !runHaltedByRisk && !intradayDollarsBreached && !intradayPctBreached && !intradayOrdersBreached;

      const longChecks = parsed.longConditions.map((expr) => ({
        expr,
        passed: evalSimpleClause(expr, ctx),
      }));
      const shortChecks = parsed.shortConditions.map((expr) => ({
        expr,
        passed: evalSimpleClause(expr, ctx),
      }));

      const longSignal =
        riskAllowed &&
        cooldownOk &&
        maxTradesOk &&
        allowLong &&
        longChecks.length > 0 &&
        longChecks.every((ck) => ck.passed);
      const shortSignal =
        riskAllowed &&
        cooldownOk &&
        maxTradesOk &&
        allowShort &&
        !longSignal &&
        shortChecks.length > 0 &&
        shortChecks.every((ck) => ck.passed);

      if (longSignal || shortSignal || i >= candles.length - 320) {
        debugBars.push({
          t: c.t,
          close: c.c,
          ema9: Number(ema9.toFixed(2)),
          ema21: Number(ema21.toFixed(2)),
          vwap: Number(vwap.toFixed(2)),
          rsi14: Number(rsi14.toFixed(1)),
          delta: Math.round(barDelta),
          cvd: Math.round(cvd),
          netGex: nGex,
          fired: longSignal ? 'LONG' : shortSignal ? 'SHORT' : 'NONE',
          longChecks,
          shortChecks,
        });
      }

      if (longSignal || shortSignal) {
        const targetSide = longSignal ? 'LONG' : 'SHORT';
        if (openPos && openPos.side !== targetSide) {
          finalizeExit(openPos, c.c, c.t, 'SIGNAL', i, barSnapshot);
          openPos = null;
        }
        if (!openPos) {
          const entryFilled: number = targetSide === 'LONG' ? c.c + adversePerSidePts : c.c - adversePerSidePts;
          const baseSlDist =
            parsed.stopLossTicks !== null
              ? parsed.stopLossTicks * tickSize
              : entryFilled * ((parsed.stopLossPct ?? 0.6) / 100);
          let baseTpDist =
            parsed.takeProfitTicks !== null
              ? parsed.takeProfitTicks * tickSize
              : entryFilled * ((parsed.takeProfitPct ?? 1.4) / 100);

          // Structural Volume Profile / Wall TP Target Resolution
          if (parsed.tpTarget !== 'NONE') {
            let candidateTarget: number | null = null;
            if (parsed.tpTarget === 'HVN') {
              candidateTarget = targetSide === 'LONG' ? vpStruct.hvnAbove : vpStruct.hvnBelow;
            } else if (parsed.tpTarget === 'LVN') {
              candidateTarget = targetSide === 'LONG' ? vpStruct.lvnAbove : vpStruct.lvnBelow;
            } else if (parsed.tpTarget === 'HVN_OR_LVN') {
              const candA = targetSide === 'LONG' ? vpStruct.hvnAbove : vpStruct.hvnBelow;
              const candB = targetSide === 'LONG' ? vpStruct.lvnAbove : vpStruct.lvnBelow;
              const dA = targetSide === 'LONG' ? candA - entryFilled : entryFilled - candA;
              const dB = targetSide === 'LONG' ? candB - entryFilled : entryFilled - candB;
              const minViable = Math.max(baseSlDist * 1.1, tickSize * 4);
              if (dA >= minViable && dB >= minViable) candidateTarget = Math.min(dA, dB) === dA ? candA : candB;
              else candidateTarget = dA >= dB ? candA : candB;
            } else if (parsed.tpTarget === 'POC') {
              candidateTarget = vpStruct.poc;
            } else if (parsed.tpTarget === 'VAH') {
              candidateTarget = vpStruct.vah;
            } else if (parsed.tpTarget === 'VAL') {
              candidateTarget = vpStruct.val;
            } else if (parsed.tpTarget === 'VWAP') {
              candidateTarget = vwap;
            } else if (parsed.tpTarget === 'CALL_WALL') {
              candidateTarget = ctx.call_wall;
            } else if (parsed.tpTarget === 'PUT_WALL') {
              candidateTarget = ctx.put_wall;
            }
            if (candidateTarget !== null && Number.isFinite(candidateTarget)) {
              const dist = targetSide === 'LONG' ? candidateTarget - entryFilled : entryFilled - candidateTarget;
              if (dist >= Math.max(tickSize * 4, baseSlDist * 0.6)) {
                baseTpDist = dist;
              }
            }
          }

          const slDist = Math.max(tickSize, baseSlDist * slScale);
          const tpDist = Math.max(tickSize, baseTpDist * tpScale);
          const slTicks = Number((slDist / tickSize).toFixed(1));
          const tpTicks = Number((tpDist / tickSize).toFixed(1));
          const trailDist = effTrailTicks && effTrailTicks > 0 ? effTrailTicks * tickSize : 0;
          const beTriggerDist = effBeTicks && effBeTicks > 0 ? effBeTicks * tickSize : 0;
          const tradeId = `tr_${trades.length + 1}`;
          const firedRules: string[] = [...(targetSide === 'LONG' ? parsed.longConditions : parsed.shortConditions)];
          if (htfTimeframe !== 'none') firedRules.push(`HTF:${htfTimeframe}=${htfBias}`);

          openPos = {
            tradeId,
            side: targetSide,
            entryTime: c.t,
            entryPrice: entryFilled,
            slDist,
            tpDist,
            slStopPrice: slDist > 0 ? (targetSide === 'LONG' ? entryFilled - slDist : entryFilled + slDist) : null,
            tpTargetPrice: tpDist > 0 ? (targetSide === 'LONG' ? entryFilled + tpDist : entryFilled - tpDist) : null,
            trailDist,
            beTriggerDist,
            beActivated: false,
            trailedBeyondBe: false,
            slTicks,
            tpTicks,
            maePoints: 0,
            mfePoints: 0,
            netGex: greek?.net_gex ?? null,
            netDex: greek?.net_dex ?? null,
            delta: greek?.atm_delta ?? 0.5,
            entryContext: {
              ...barSnapshot,
              firedRules,
            },
          };
          tradesPerDayMap.set(dayKey, dayTradesCount + 1);
          dayFilledOrders += 1;
          markers.push({
            time: c.t,
            price: entryFilled,
            side: targetSide === 'LONG' ? 'BUY' : 'SELL',
            label: targetSide === 'LONG' ? 'B' : 'S',
            tradeId,
          });
        }
      }
      prevBarDelta = barDelta;
    }

    prevClose = c.c;
    prevVwap = vwap;
    prevCustom = curCustom;
  }

  if (openPos) {
    const lastC = candles[candles.length - 1];
    finalizeExit(openPos, lastC.c, lastC.t, 'EOD', candles.length - 1);
  }

  const indicatorSeries: ChartOverlaySeries[] = [
    ...[...customSeriesMap.values()].filter((s) => s.points.length > 0),
    ...[...builtinSeriesMap.values()].filter((s) => s.points.length > 0),
  ];

  return {
    result: summarizeRunFromTrades({
      id: `auto_${Date.now()}`,
      name: resolvedName,
      mode: 'auto_pinescript',
      symbol,
      timeframe,
      startDate,
      endDate,
      initialCapital,
      trades,
      pineCode,
      htfTimeframe,
      stressConfig,
      indicatorSeries,
    }),
    markers,
    parsed,
    debugBars,
  };
}

export interface SlippageStressPoint {
  slippageTicks: number;
  netPnl: number;
  profitFactor: number;
  expectancyDollars: number;
  maxDrawdownPct: number;
  winRatePct: number;
  totalTrades: number;
}

export function runSlippageStressCurve(params: {
  symbol: string;
  timeframe: OrderflowTimeframe;
  startDate: string;
  endDate: string;
  candles: OrderflowCandle[];
  greeksTimeline: HistoricalGreekProfile[];
  pineCode: string;
  qty: number;
  pointMultiplier: number;
  initialCapital: number;
  htfTimeframe?: OrderflowTimeframe | 'none';
  spreadTicks: number;
  commissionPerSide: number;
  fillAssumption?: FillAssumption;
}): SlippageStressPoint[] {
  const ticksList = [0, 1, 2, 4, 8];
  return ticksList.map((slTicks) => {
    const { result } = runPineScriptAutoBacktest({
      ...params,
      stressConfig: {
        spreadTicks: params.spreadTicks,
        slippageTicks: slTicks,
        commissionPerSide: params.commissionPerSide,
      },
    });
    return {
      slippageTicks: slTicks,
      netPnl: result.netPnl,
      profitFactor: result.profitFactor,
      expectancyDollars: result.expectancyDollars,
      maxDrawdownPct: result.maxDrawdownPct,
      winRatePct: result.winRatePct,
      totalTrades: result.totalTrades,
    };
  });
}

export interface ParameterSensitivityCell {
  slScale: number;
  tpScale: number;
  netPnl: number;
  sharpeRatio: number;
  winRatePct: number;
  profitFactor: number;
  totalTrades: number;
}

export function runParameterSensitivityMatrix(params: {
  symbol: string;
  timeframe: OrderflowTimeframe;
  startDate: string;
  endDate: string;
  candles: OrderflowCandle[];
  greeksTimeline: HistoricalGreekProfile[];
  pineCode: string;
  qty: number;
  pointMultiplier: number;
  initialCapital: number;
  htfTimeframe?: OrderflowTimeframe | 'none';
  stressConfig?: ExecutionStressConfig;
  fillAssumption?: FillAssumption;
}): ParameterSensitivityCell[] {
  const scales = [0.75, 1.0, 1.25, 1.5];
  const cells: ParameterSensitivityCell[] = [];
  for (const slScale of scales) {
    for (const tpScale of scales) {
      const { result } = runPineScriptAutoBacktest({
        ...params,
        slScale,
        tpScale,
      });
      cells.push({
        slScale,
        tpScale,
        netPnl: result.netPnl,
        sharpeRatio: result.sharpeRatio,
        winRatePct: result.winRatePct,
        profitFactor: result.profitFactor,
        totalTrades: result.totalTrades,
      });
    }
  }
  return cells;
}

export interface OptimizerCandidate {
  id: string;
  slScale: number;
  tpScale: number;
  trailingStopTicks: number | null;
  breakevenTriggerTicks: number | null;
  slTicksUsed: number;
  tpTicksUsed: number;
  totalTrades: number;
  winRatePct: number;
  profitFactor: number;
  sharpeRatio: number;
  maxDrawdownPct: number;
  netPnl: number;
  returnPct: number;
}

export function runStrategyGridOptimizer(params: {
  symbol: string;
  timeframe: OrderflowTimeframe;
  startDate: string;
  endDate: string;
  candles: OrderflowCandle[];
  greeksTimeline: HistoricalGreekProfile[];
  pineCode: string;
  qty: number;
  pointMultiplier: number;
  initialCapital: number;
  htfTimeframe?: OrderflowTimeframe | 'none';
  stressConfig?: ExecutionStressConfig;
  fillAssumption?: FillAssumption;
  exitEodOverride?: boolean | null;
  cooldownBarsOverride?: number | null;
  maxTradesPerDayOverride?: number | null;
}): OptimizerCandidate[] {
  const parsed = extractRulesFromPineCode(params.pineCode);
  const baseSlT = parsed.stopLossTicks ?? Math.max(8, Math.round(((params.candles[0]?.c || 1000) * ((parsed.stopLossPct ?? 0.6) / 100)) / getTickSize(params.symbol)));
  const baseTpT = parsed.takeProfitTicks ?? Math.max(16, Math.round(((params.candles[0]?.c || 1000) * ((parsed.takeProfitPct ?? 1.4) / 100)) / getTickSize(params.symbol)));
  const slScales = [0.75, 1.0, 1.35];
  const tpScales = [0.85, 1.0, 1.35, 1.75];
  const exitModes: Array<{ trail: number | null; be: number | null }> = [
    { trail: null, be: null },
    { trail: Math.max(4, Math.round(baseSlT * 0.75)), be: null },
    { trail: null, be: Math.max(4, Math.round(baseTpT * 0.45)) },
  ];

  const rows: OptimizerCandidate[] = [];
  for (const slScale of slScales) {
    for (const tpScale of tpScales) {
      for (const em of exitModes) {
        const { result } = runPineScriptAutoBacktest({
          ...params,
          slScale,
          tpScale,
          trailingStopTicksOverride: em.trail,
          breakevenTriggerTicksOverride: em.be,
          exitEodOverride: params.exitEodOverride,
          cooldownBarsOverride: params.cooldownBarsOverride,
          maxTradesPerDayOverride: params.maxTradesPerDayOverride,
          fillAssumption: params.fillAssumption,
        });
        rows.push({
          id: `${slScale}_${tpScale}_${em.trail ?? 0}_${em.be ?? 0}`,
          slScale,
          tpScale,
          trailingStopTicks: em.trail,
          breakevenTriggerTicks: em.be,
          slTicksUsed: Math.max(1, Math.round(baseSlT * slScale)),
          tpTicksUsed: Math.max(1, Math.round(baseTpT * tpScale)),
          totalTrades: result.totalTrades,
          winRatePct: result.winRatePct,
          profitFactor: result.profitFactor,
          sharpeRatio: result.sharpeRatio,
          maxDrawdownPct: result.maxDrawdownPct,
          netPnl: result.netPnl,
          returnPct: result.returnPct,
        });
      }
    }
  }

  return [...rows].sort((a, b) => {
    if (b.sharpeRatio !== a.sharpeRatio) return b.sharpeRatio - a.sharpeRatio;
    if (b.netPnl !== a.netPnl) return b.netPnl - a.netPnl;
    return b.profitFactor - a.profitFactor;
  });
}

export function runMonteCarloSimulation(
  trades: BacktestTrade[],
  initialCapital: number,
  iterations = 2000,
  ruinFloorPct = 35,
): MonteCarloResult {
  const n = Math.max(trades.length, 1);
  const pnls = trades.length ? trades.map((t) => t.pnlDollars) : [0];
  const steps = n + 1;

  const eqMatrix: number[][] = Array.from({ length: steps }, () => []);
  const finalEquities: number[] = [];
  const maxDrawdowns: number[] = [];
  const samplePaths: number[][] = [];
  let ruinCount = 0;

  let seed = 133742 + trades.length * 7919;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  for (let it = 0; it < iterations; it++) {
    let eq = initialCapital;
    let peak = initialCapital;
    let maxDd = 0;
    let ruined = false;
    const path: number[] = [initialCapital];
    eqMatrix[0].push(initialCapital);

    for (let s = 1; s < steps; s++) {
      const idx = Math.floor(rand() * pnls.length);
      eq += pnls[idx];
      if (eq > peak) peak = eq;
      const dd = peak > 0 ? ((peak - eq) / peak) * 100 : 0;
      if (dd > maxDd) maxDd = dd;
      if (dd >= ruinFloorPct || eq <= initialCapital * (1 - ruinFloorPct / 100)) ruined = true;
      eqMatrix[s].push(eq);
      if (it < 18) path.push(Number(eq.toFixed(0)));
    }
    if (it < 18) samplePaths.push(path);
    finalEquities.push(eq);
    maxDrawdowns.push(maxDd);
    if (ruined) ruinCount += 1;
  }

  const pct = (arr: number[], q: number) => {
    const sorted = [...arr].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * (sorted.length - 1))))] ?? 0;
  };

  const p5Curve: number[] = [];
  const p25Curve: number[] = [];
  const p50Curve: number[] = [];
  const p75Curve: number[] = [];
  const p95Curve: number[] = [];
  for (let s = 0; s < steps; s++) {
    const col = eqMatrix[s].sort((a, b) => a - b);
    p5Curve.push(Number(col[Math.floor(0.05 * (col.length - 1))].toFixed(0)));
    p25Curve.push(Number(col[Math.floor(0.25 * (col.length - 1))].toFixed(0)));
    p50Curve.push(Number(col[Math.floor(0.5 * (col.length - 1))].toFixed(0)));
    p75Curve.push(Number(col[Math.floor(0.75 * (col.length - 1))].toFixed(0)));
    p95Curve.push(Number(col[Math.floor(0.95 * (col.length - 1))].toFixed(0)));
  }

  const profitPaths = finalEquities.filter((f) => f > initialCapital).length;
  const winPnls = pnls.filter((p) => p > 0);
  const lossPnls = pnls.filter((p) => p < 0).map((p) => Math.abs(p));
  const winProb = winPnls.length / Math.max(pnls.length, 1);
  const avgW = winPnls.length ? winPnls.reduce((a, b) => a + b, 0) / winPnls.length : 0;
  const avgL = lossPnls.length ? lossPnls.reduce((a, b) => a + b, 0) / lossPnls.length : 1;
  const payoff = avgL > 0 ? avgW / avgL : 1;
  const kelly = payoff > 0 ? Math.max(0, Math.min(50, (winProb - (1 - winProb) / payoff) * 100)) : 0;

  const ddBuckets = [
    { label: '0–5%', lo: 0, hi: 5 },
    { label: '5–10%', lo: 5, hi: 10 },
    { label: '10–15%', lo: 10, hi: 15 },
    { label: '15–25%', lo: 15, hi: 25 },
    { label: '25%+', lo: 25, hi: 999 },
  ];
  const drawdownHistogram = ddBuckets.map((b) => ({
    bucket: b.label,
    count: maxDrawdowns.filter((d) => d >= b.lo && d < b.hi).length,
  }));

  return {
    iterations,
    tradesPerPath: n,
    p5Curve,
    p25Curve,
    p50Curve,
    p75Curve,
    p95Curve,
    samplePaths,
    medianFinalEquity: Number(pct(finalEquities, 0.5).toFixed(0)),
    p5FinalEquity: Number(pct(finalEquities, 0.05).toFixed(0)),
    p95FinalEquity: Number(pct(finalEquities, 0.95).toFixed(0)),
    probProfitPct: Number(((profitPaths / iterations) * 100).toFixed(1)),
    riskOfRuinPct: Number(((ruinCount / iterations) * 100).toFixed(2)),
    medianMaxDrawdownPct: Number(pct(maxDrawdowns, 0.5).toFixed(2)),
    p95MaxDrawdownPct: Number(pct(maxDrawdowns, 0.95).toFixed(2)),
    kellyFractionPct: Number(kelly.toFixed(1)),
    drawdownHistogram,
  };
}

export function analyzeWalkForwardAndGex(trades: BacktestTrade[], initialCapital: number) {
  const folds: Array<{
    fold: string;
    trades: number;
    winRatePct: number;
    netPnl: number;
    profitFactor: number;
    phase: 'In-Sample' | 'Out-of-Sample';
  }> = [];

  if (trades.length >= 4) {
    const chunkSize = Math.max(1, Math.floor(trades.length / 4));
    for (let f = 0; f < 4; f++) {
      const slice = f === 3 ? trades.slice(f * chunkSize) : trades.slice(f * chunkSize, (f + 1) * chunkSize);
      const wins = slice.filter((t) => t.pnlDollars > 0);
      const losses = slice.filter((t) => t.pnlDollars < 0);
      const gw = wins.reduce((s, t) => s + t.pnlDollars, 0);
      const gl = losses.reduce((s, t) => s + Math.abs(t.pnlDollars), 0);
      folds.push({
        fold: `Split ${f + 1}/4`,
        trades: slice.length,
        winRatePct: slice.length ? Number(((wins.length / slice.length) * 100).toFixed(1)) : 0,
        netPnl: Number((gw - gl).toFixed(2)),
        profitFactor: gl > 0 ? Number((gw / gl).toFixed(2)) : gw > 0 ? 9.99 : 0,
        phase: f < 2 ? 'In-Sample' : 'Out-of-Sample',
      });
    }
  }

  const gexBucketMap = new Map<string, BacktestTrade[]>();
  for (const t of trades) {
    const gexBucket =
      t.netGexAtEntry === null
        ? 'Neutral GEX'
        : t.netGexAtEntry >= 0
          ? 'Positive GEX (Dealer Pin)'
          : 'Negative GEX (Dealer Amp)';
    const key = `${gexBucket} · ${t.side}`;
    const arr = gexBucketMap.get(key) ?? [];
    arr.push(t);
    gexBucketMap.set(key, arr);
  }

  const gexBuckets = [...gexBucketMap.entries()].map(([label, list]) => {
    const wins = list.filter((t) => t.pnlDollars > 0).length;
    const net = list.reduce((s, t) => s + t.pnlDollars, 0);
    return {
      label,
      trades: list.length,
      winRatePct: Number(((wins / Math.max(list.length, 1)) * 100).toFixed(1)),
      netPnl: Number(net.toFixed(2)),
      returnContributionPct: Number(((net / Math.max(initialCapital, 1)) * 100).toFixed(2)),
    };
  });

  return { folds, gexBuckets };
}
