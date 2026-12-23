import type { ChartOverlaySeries, HistoricalGreekProfile, OrderflowCandle } from './quantMath';

export interface SavedPineIndicator {
  id: string;
  name: string;
  code: string;
  enabled: boolean;
  overlay: boolean;
  updatedAt: number;
}

export interface PineIndicatorEvalResult {
  title: string;
  overlay: boolean;
  kind: 'indicator' | 'strategy';
  series: ChartOverlaySeries[];
  warnings: string[];
  errors: string[];
  entrySignals: { longCount: number; shortCount: number };
}

export const PINE_SCRIPTS_STORAGE_KEY = 'deepgex_pine_indicators_v1';

export const PINE_V5_TEMPLATES: Array<{ id: string; name: string; code: string }> = [
  {
    id: 'ema_ribbon',
    name: 'EMA Fast / Slow Cross',
    code: `//@version=5
indicator("EMA Fast / Slow", overlay=true)
fastLen = input.int(9, title="Fast Length")
slowLen = input.int(21, title="Slow Length")
fast = ta.ema(close, fastLen)
slow = ta.ema(close, slowLen)
plot(fast, title="EMA Fast", color=color.aqua, linewidth=2)
plot(slow, title="EMA Slow", color=color.orange, linewidth=2)`,
  },
  {
    id: 'hl_channel',
    name: 'Donchian High/Low Channel',
    code: `//@version=5
indicator("Donchian 20", overlay=true)
len = input.int(20, title="Length")
hi = ta.highest(high, len)
lo = ta.lowest(low, len)
mid = (hi + lo) / 2
plot(hi, title="Upper", color=color.lime, linewidth=1)
plot(mid, title="Mid", color=color.yellow, linewidth=1)
plot(lo, title="Lower", color=color.red, linewidth=1)`,
  },
  {
    id: 'rsi_sub',
    name: 'RSI Momentum (Sub-Pane)',
    code: `//@version=5
indicator("Custom RSI 14", overlay=false)
len = input.int(14, title="RSI Length")
r = ta.rsi(close, len)
plot(r, title="RSI", color=color.purple, linewidth=2)
hline(70, title="OB", color=color.red)
hline(30, title="OS", color=color.green)`,
  },
  {
    id: 'gex_strategy',
    name: 'GEX Flip Trend Strategy',
    code: `//@version=5
strategy("GEX Flip EMA Strategy", overlay=true)
fastLen = input.int(9, title="Fast EMA")
slowLen = input.int(21, title="Slow EMA")
fast = ta.ema(close, fastLen)
slow = ta.ema(close, slowLen)
longCond = ta.crossover(fast, slow) and close > gamma_flip
shortCond = ta.crossunder(fast, slow) and close < gamma_flip
plot(fast, title="Fast EMA", color=color.aqua)
plot(slow, title="Slow EMA", color=color.orange)
if longCond
    strategy.entry("Long", strategy.long)
if shortCond
    strategy.entry("Short", strategy.short)`,
  },
];

const NAMED_COLORS: Record<string, string> = {
  red: '#ef4444',
  green: '#22c55e',
  lime: '#84cc16',
  blue: '#3b82f6',
  aqua: '#06b6d4',
  teal: '#14b8a6',
  yellow: '#facc15',
  orange: '#f97316',
  purple: '#a855f7',
  fuchsia: '#e879f9',
  pink: '#fb7185',
  white: '#f8fafc',
  silver: '#cbd5e1',
  gray: '#94a3b8',
  grey: '#94a3b8',
  maroon: '#be123c',
  olive: '#84cc16',
  navy: '#60a5fa',
  black: '#334155',
};

const PALETTE_FALLBACK = ['#38bdf8', '#f97316', '#a855f7', '#22c55e', '#facc15', '#fb7185', '#14b8a6'];

export function resolvePineColor(raw: string | undefined, fallbackIdx = 0): string {
  if (!raw) return PALETTE_FALLBACK[fallbackIdx % PALETTE_FALLBACK.length];
  const s = raw.trim().replace(/^['"]|['"]$/g, '');
  const hexMatch = s.match(/#[0-9a-fA-F]{6}|#[0-9a-fA-F]{3}/);
  if (hexMatch) return hexMatch[0];
  const named = s.toLowerCase().match(/color\.([a-z]+)/);
  if (named && NAMED_COLORS[named[1]]) return NAMED_COLORS[named[1]];
  if (NAMED_COLORS[s.toLowerCase()]) return NAMED_COLORS[s.toLowerCase()];
  return PALETTE_FALLBACK[fallbackIdx % PALETTE_FALLBACK.length];
}

export function loadSavedPineIndicators(): SavedPineIndicator[] {
  try {
    const raw = localStorage.getItem(PINE_SCRIPTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x) => x && typeof x.id === 'string' && typeof x.code === 'string')
      .map((x) => ({
        id: String(x.id),
        name: String(x.name || 'Custom Script'),
        code: String(x.code),
        enabled: x.enabled !== false,
        overlay: x.overlay !== false,
        updatedAt: Number(x.updatedAt || Date.now()),
      }));
  } catch {
    return [];
  }
}

export function savePineIndicators(list: SavedPineIndicator[]): void {
  try {
    localStorage.setItem(PINE_SCRIPTS_STORAGE_KEY, JSON.stringify(list));
  } catch {
    // ignore storage quota errors
  }
}

export function parsePineHeader(code: string): { title: string; overlay: boolean; kind: 'indicator' | 'strategy' } {
  const indMatch = code.match(/\b(indicator|strategy)\s*\(([^)]*)\)/i);
  if (!indMatch) return { title: 'Custom Pine v5', overlay: true, kind: 'indicator' };
  const kind = indMatch[1].toLowerCase() === 'strategy' ? 'strategy' : 'indicator';
  const args = indMatch[2] || '';
  const titleMatch = args.match(/['"]([^'"]+)['"]/);
  const ovMatch = args.match(/\boverlay\s*=\s*(true|false)/i);
  return {
    title: titleMatch ? titleMatch[1] : kind === 'strategy' ? 'Custom Strategy' : 'Custom Indicator',
    overlay: ovMatch ? ovMatch[1].toLowerCase() === 'true' : true,
    kind,
  };
}

// ---------- Safe Deterministic Expression Tokenizer & Recursive-Descent Parser (NO eval / NO new Function) ----------

type Tok =
  | { type: 'num'; val: number }
  | { type: 'ident'; val: string }
  | { type: 'op'; val: string }
  | { type: 'lparen' }
  | { type: 'rparen' }
  | { type: 'lbrack' }
  | { type: 'rbrack' }
  | { type: 'comma' }
  | { type: 'qmark' }
  | { type: 'colon' };

function tokenizeExpr(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t') {
      i++;
      continue;
    }
    if (ch === '(') { out.push({ type: 'lparen' }); i++; continue; }
    if (ch === ')') { out.push({ type: 'rparen' }); i++; continue; }
    if (ch === '[') { out.push({ type: 'lbrack' }); i++; continue; }
    if (ch === ']') { out.push({ type: 'rbrack' }); i++; continue; }
    if (ch === ',') { out.push({ type: 'comma' }); i++; continue; }
    if (ch === '?') { out.push({ type: 'qmark' }); i++; continue; }
    if (ch === ':') { out.push({ type: 'colon' }); i++; continue; }
    if (ch === '"' || ch === "'") {
      // skip string literals inside expressions
      const q = ch;
      i++;
      while (i < src.length && src[i] !== q) i++;
      i++;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === '>=' || two === '<=' || two === '==' || two === '!=') {
      out.push({ type: 'op', val: two });
      i += 2;
      continue;
    }
    if ('+-*/><'.includes(ch)) {
      out.push({ type: 'op', val: ch });
      i++;
      continue;
    }
    if ((ch >= '0' && ch <= '9') || (ch === '.' && i + 1 < src.length && src[i + 1] >= '0' && src[i + 1] <= '9')) {
      let j = i;
      while (j < src.length && ((src[j] >= '0' && src[j] <= '9') || src[j] === '.')) j++;
      out.push({ type: 'num', val: Number(src.slice(i, j)) });
      i = j;
      continue;
    }
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_') {
      let j = i;
      while (j < src.length && /[a-zA-Z0-9_.]/.test(src[j])) j++;
      out.push({ type: 'ident', val: src.slice(i, j) });
      i = j;
      continue;
    }
    i++;
  }
  return out;
}

type SeriesLookup = (name: string, barIdx: number, offset: number) => number;
type CallFn = (fnName: string, args: number[], rawArgNames: string[], barIdx: number) => number;

function evalExprAtBar(expr: string, barIdx: number, lookup: SeriesLookup, callFn: CallFn): number {
  const toks = tokenizeExpr(expr);
  if (!toks.length) return NaN;
  let pos = 0;

  const peek = () => toks[pos];
  const consume = () => toks[pos++];

  const parseTernary = (): number => {
    const cond = parseOr();
    if (peek()?.type === 'qmark') {
      consume();
      const thenVal = parseTernary();
      if (peek()?.type === 'colon') consume();
      const elseVal = parseTernary();
      return cond !== 0 && Number.isFinite(cond) ? thenVal : elseVal;
    }
    return cond;
  };

  const parseOr = (): number => {
    let left = parseAnd();
    while (peek()?.type === 'ident' && (peek() as { type: 'ident'; val: string }).val === 'or') {
      consume();
      const right = parseAnd();
      left = (left !== 0 && Number.isFinite(left)) || (right !== 0 && Number.isFinite(right)) ? 1 : 0;
    }
    return left;
  };

  const parseAnd = (): number => {
    let left = parseEq();
    while (peek()?.type === 'ident' && (peek() as { type: 'ident'; val: string }).val === 'and') {
      consume();
      const right = parseEq();
      left = left !== 0 && Number.isFinite(left) && right !== 0 && Number.isFinite(right) ? 1 : 0;
    }
    return left;
  };

  const parseEq = (): number => {
    let left = parseCmp();
    while (peek()?.type === 'op' && ((peek() as { type: 'op'; val: string }).val === '==' || (peek() as { type: 'op'; val: string }).val === '!=')) {
      const op = (consume() as { type: 'op'; val: string }).val;
      const right = parseCmp();
      left = op === '==' ? (left === right ? 1 : 0) : left !== right ? 1 : 0;
    }
    return left;
  };

  const parseCmp = (): number => {
    let left = parseAdd();
    while (
      peek()?.type === 'op' &&
      ['>', '<', '>=', '<='].includes((peek() as { type: 'op'; val: string }).val)
    ) {
      const op = (consume() as { type: 'op'; val: string }).val;
      const right = parseAdd();
      if (!Number.isFinite(left) || !Number.isFinite(right)) {
        left = 0;
      } else {
        left =
          op === '>'
            ? left > right ? 1 : 0
            : op === '<'
              ? left < right ? 1 : 0
              : op === '>='
                ? left >= right ? 1 : 0
                : left <= right ? 1 : 0;
      }
    }
    return left;
  };

  const parseAdd = (): number => {
    let left = parseMul();
    while (peek()?.type === 'op' && ((peek() as { type: 'op'; val: string }).val === '+' || (peek() as { type: 'op'; val: string }).val === '-')) {
      const op = (consume() as { type: 'op'; val: string }).val;
      const right = parseMul();
      left = op === '+' ? left + right : left - right;
    }
    return left;
  };

  const parseMul = (): number => {
    let left = parseUnary();
    while (peek()?.type === 'op' && ((peek() as { type: 'op'; val: string }).val === '*' || (peek() as { type: 'op'; val: string }).val === '/')) {
      const op = (consume() as { type: 'op'; val: string }).val;
      const right = parseUnary();
      left = op === '*' ? left * right : right === 0 ? NaN : left / right;
    }
    return left;
  };

  const parseUnary = (): number => {
    const tk = peek();
    if (tk?.type === 'op' && tk.val === '-') {
      consume();
      return -parseUnary();
    }
    if (tk?.type === 'op' && tk.val === '+') {
      consume();
      return parseUnary();
    }
    if (tk?.type === 'ident' && tk.val === 'not') {
      consume();
      const v = parseUnary();
      return v === 0 || !Number.isFinite(v) ? 1 : 0;
    }
    return parsePrimary();
  };

  const parsePrimary = (): number => {
    const tk = peek();
    if (!tk) return NaN;
    if (tk.type === 'num') {
      consume();
      return tk.val;
    }
    if (tk.type === 'lparen') {
      consume();
      const v = parseTernary();
      if (peek()?.type === 'rparen') consume();
      return v;
    }
    if (tk.type === 'ident') {
      consume();
      const id = tk.val;
      if (id === 'true') return 1;
      if (id === 'false') return 0;
      if (id === 'na') return NaN;
      // Function call
      if (peek()?.type === 'lparen') {
        consume();
        const args: number[] = [];
        const rawNames: string[] = [];
        if (peek()?.type !== 'rparen') {
          while (pos < toks.length) {
            const look = peek();
            const rawId = look?.type === 'ident' ? look.val : '';
            // Support named args like title=... or length=...
            if (look?.type === 'ident' && toks[pos + 1]?.type === 'op' && (toks[pos + 1] as { type: 'op'; val: string }).val === '=') {
              consume();
              consume();
              rawNames.push('');
              args.push(parseTernary());
            } else {
              rawNames.push(rawId);
              args.push(parseTernary());
            }
            if (peek()?.type === 'comma') consume();
            else break;
          }
        }
        if (peek()?.type === 'rparen') consume();
        return callFn(id.toLowerCase(), args, rawNames, barIdx);
      }
      // Series subscript var[offset]
      let offset = 0;
      if (peek()?.type === 'lbrack') {
        consume();
        offset = Math.max(0, Math.round(parseTernary()));
        if (peek()?.type === 'rbrack') consume();
      }
      return lookup(id.toLowerCase(), barIdx, offset);
    }
    consume();
    return NaN;
  };

  return parseTernary();
}

function splitTopLevelArgs(argStr: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let cur = '';
  for (let i = 0; i < argStr.length; i++) {
    const ch = argStr[i];
    if (quote) {
      cur += ch;
      if (ch === quote && argStr[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function computeSma(series: number[], len: number): number[] {
  const n = Math.max(1, Math.round(len));
  const out = new Array<number>(series.length).fill(NaN);
  let sum = 0;
  let valid = 0;
  for (let i = 0; i < series.length; i++) {
    const v = series[i];
    if (Number.isFinite(v)) {
      sum += v;
      valid++;
    }
    if (i >= n) {
      const old = series[i - n];
      if (Number.isFinite(old)) {
        sum -= old;
        valid--;
      }
    }
    if (i >= n - 1 && valid > 0) out[i] = sum / valid;
  }
  return out;
}

function computeEma(series: number[], len: number): number[] {
  const n = Math.max(1, Math.round(len));
  const k = 2 / (n + 1);
  const out = new Array<number>(series.length).fill(NaN);
  let prev = NaN;
  for (let i = 0; i < series.length; i++) {
    const v = series[i];
    if (!Number.isFinite(v)) {
      out[i] = prev;
      continue;
    }
    prev = Number.isFinite(prev) ? v * k + prev * (1 - k) : v;
    out[i] = prev;
  }
  return out;
}

function computeWma(series: number[], len: number): number[] {
  const n = Math.max(1, Math.round(len));
  const out = new Array<number>(series.length).fill(NaN);
  const denom = (n * (n + 1)) / 2;
  for (let i = n - 1; i < series.length; i++) {
    let acc = 0;
    let ok = true;
    for (let j = 0; j < n; j++) {
      const v = series[i - n + 1 + j];
      if (!Number.isFinite(v)) { ok = false; break; }
      acc += v * (j + 1);
    }
    if (ok) out[i] = acc / denom;
  }
  return out;
}

function computeStdev(series: number[], len: number): number[] {
  const n = Math.max(1, Math.round(len));
  const out = new Array<number>(series.length).fill(NaN);
  for (let i = n - 1; i < series.length; i++) {
    let sum = 0;
    let ok = true;
    for (let j = 0; j < n; j++) {
      const v = series[i - j];
      if (!Number.isFinite(v)) { ok = false; break; }
      sum += v;
    }
    if (!ok) continue;
    const mean = sum / n;
    let sq = 0;
    for (let j = 0; j < n; j++) {
      const d = series[i - j] - mean;
      sq += d * d;
    }
    out[i] = Math.sqrt(sq / n);
  }
  return out;
}

function computeHighest(series: number[], len: number): number[] {
  const n = Math.max(1, Math.round(len));
  const out = new Array<number>(series.length).fill(NaN);
  for (let i = 0; i < series.length; i++) {
    let m = -Infinity;
    for (let j = Math.max(0, i - n + 1); j <= i; j++) {
      if (Number.isFinite(series[j]) && series[j] > m) m = series[j];
    }
    out[i] = Number.isFinite(m) ? m : NaN;
  }
  return out;
}

function computeLowest(series: number[], len: number): number[] {
  const n = Math.max(1, Math.round(len));
  const out = new Array<number>(series.length).fill(NaN);
  for (let i = 0; i < series.length; i++) {
    let m = Infinity;
    for (let j = Math.max(0, i - n + 1); j <= i; j++) {
      if (Number.isFinite(series[j]) && series[j] < m) m = series[j];
    }
    out[i] = Number.isFinite(m) ? m : NaN;
  }
  return out;
}

function computeRsi(series: number[], len: number): number[] {
  const n = Math.max(1, Math.round(len));
  const out = new Array<number>(series.length).fill(NaN);
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i < series.length; i++) {
    const chg = series[i] - series[i - 1];
    const g = chg > 0 ? chg : 0;
    const l = chg < 0 ? -chg : 0;
    if (i <= n) {
      avgGain += g / n;
      avgLoss += l / n;
      if (i === n) out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
    } else {
      avgGain = (avgGain * (n - 1) + g) / n;
      avgLoss = (avgLoss * (n - 1) + l) / n;
      out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
    }
  }
  return out;
}

function computeAtr(candles: OrderflowCandle[], len: number): number[] {
  const n = Math.max(1, Math.round(len));
  const out = new Array<number>(candles.length).fill(NaN);
  let prevAtr = NaN;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const tr =
      i === 0
        ? c.h - c.l
        : Math.max(c.h - c.l, Math.abs(c.h - candles[i - 1].c), Math.abs(c.l - candles[i - 1].c));
    if (!Number.isFinite(prevAtr)) prevAtr = tr;
    else prevAtr = (prevAtr * (n - 1) + tr) / n;
    if (i >= n - 1) out[i] = prevAtr;
  }
  return out;
}

export function evaluatePineIndicator(
  scriptId: string,
  code: string,
  candles: OrderflowCandle[],
  greekContext?: {
    netGex?: number;
    netDex?: number;
    netVanna?: number;
    netCharm?: number;
    netVega?: number;
    netTheta?: number;
    callWall?: number | null;
    putWall?: number | null;
    gammaFlip?: number | null;
    ivPct?: number;
    vix?: number;
    timeline?: HistoricalGreekProfile[];
  },
): PineIndicatorEvalResult {
  const header = parsePineHeader(code);
  const warnings: string[] = [];
  const errors: string[] = [];
  if (!candles.length) {
    return {
      title: header.title,
      overlay: header.overlay,
      kind: header.kind,
      series: [],
      warnings,
      errors,
      entrySignals: { longCount: 0, shortCount: 0 },
    };
  }

  const len = candles.length;
  const vars = new Map<string, number[]>();
  const inputs = new Map<string, number>();

  // Base OHLCV + Orderflow series
  const open = candles.map((c) => c.o);
  const high = candles.map((c) => c.h);
  const low = candles.map((c) => c.l);
  const close = candles.map((c) => c.c);
  const volume = candles.map((c) => c.v);
  const delta = candles.map((c) => c.delta || 0);
  const cvd: number[] = [];
  const vwap: number[] = [];
  let runCvd = 0;
  let pvSum = 0;
  let vSum = 0;
  let prevDay = '';
  for (let i = 0; i < len; i++) {
    const c = candles[i];
    const dStr = new Date(c.t).toISOString().slice(0, 10);
    if (dStr !== prevDay) {
      pvSum = 0;
      vSum = 0;
      prevDay = dStr;
    }
    const tp = (c.h + c.l + c.c) / 3;
    pvSum += tp * Math.max(c.v, 0);
    vSum += Math.max(c.v, 0);
    vwap.push(vSum > 0 ? pvSum / vSum : c.c);
    runCvd += c.delta || 0;
    cvd.push(runCvd);
  }

  vars.set('open', open);
  vars.set('high', high);
  vars.set('low', low);
  vars.set('close', close);
  vars.set('volume', volume);
  vars.set('vol', volume);
  vars.set('delta', delta);
  vars.set('cvd', cvd);
  vars.set('vwap', vwap);
  vars.set('ta.vwap', vwap);
  vars.set('hl2', candles.map((c) => (c.h + c.l) / 2));
  vars.set('hlc3', candles.map((c) => (c.h + c.l + c.c) / 3));
  vars.set('ohlc4', candles.map((c) => (c.o + c.h + c.l + c.c) / 4));

  const fillConst = (v: number | null | undefined, fallback = NaN) =>
    new Array<number>(len).fill(typeof v === 'number' && Number.isFinite(v) ? v : fallback);
  vars.set('net_gex', fillConst(greekContext?.netGex, 0));
  vars.set('net_dex', fillConst(greekContext?.netDex, 0));
  vars.set('net_vanna', fillConst(greekContext?.netVanna, 0));
  vars.set('net_charm', fillConst(greekContext?.netCharm, 0));
  vars.set('net_vega', fillConst(greekContext?.netVega, 0));
  vars.set('net_theta', fillConst(greekContext?.netTheta, 0));
  vars.set('call_wall', fillConst(greekContext?.callWall));
  vars.set('put_wall', fillConst(greekContext?.putWall));
  vars.set('gamma_flip', fillConst(greekContext?.gammaFlip));
  vars.set('iv_pct', fillConst(greekContext?.ivPct, 0));
  vars.set('vix', fillConst(greekContext?.vix, 0));

  const lookup: SeriesLookup = (name, barIdx, offset) => {
    if (inputs.has(name)) return inputs.get(name)!;
    const arr = vars.get(name);
    if (!arr) return NaN;
    const idx = barIdx - offset;
    if (idx < 0 || idx >= arr.length) return NaN;
    return arr[idx];
  };

  // Precomputed TA cache for expression calls
  const taCache = new Map<string, number[]>();
  const getTaSeries = (fnName: string, srcKey: string, period: number): number[] => {
    const cacheKey = `${fnName}|${srcKey}|${period}`;
    const hit = taCache.get(cacheKey);
    if (hit) return hit;
    const srcArr = vars.get(srcKey) || close;
    let res: number[] = [];
    if (fnName === 'ta.sma') res = computeSma(srcArr, period);
    else if (fnName === 'ta.ema') res = computeEma(srcArr, period);
    else if (fnName === 'ta.wma') res = computeWma(srcArr, period);
    else if (fnName === 'ta.rsi') res = computeRsi(srcArr, period);
    else if (fnName === 'ta.stdev') res = computeStdev(srcArr, period);
    else if (fnName === 'ta.highest') res = computeHighest(srcArr, period);
    else if (fnName === 'ta.lowest') res = computeLowest(srcArr, period);
    else if (fnName === 'ta.atr') res = computeAtr(candles, period);
    taCache.set(cacheKey, res);
    return res;
  };

  const callFn: CallFn = (fnName, args, rawNames, barIdx) => {
    if (fnName === 'math.abs' || fnName === 'abs') return Math.abs(args[0] ?? NaN);
    if (fnName === 'math.max' || fnName === 'max') return Math.max(args[0] ?? -Infinity, args[1] ?? -Infinity);
    if (fnName === 'math.min' || fnName === 'min') return Math.min(args[0] ?? Infinity, args[1] ?? Infinity);
    if (fnName === 'math.round') return Math.round(args[0] ?? NaN);
    if (fnName === 'math.sqrt') return Math.sqrt(Math.max(0, args[0] ?? 0));
    if (fnName === 'nz') return Number.isFinite(args[0]) ? args[0] : args[1] ?? 0;
    if (fnName === 'ta.crossover') {
      if (barIdx <= 0) return 0;
      const a0 = lookup((rawNames[0] || '').toLowerCase(), barIdx - 1, 0);
      const b0 = lookup((rawNames[1] || '').toLowerCase(), barIdx - 1, 0);
      const a1 = args[0];
      const b1 = args[1];
      return Number.isFinite(a0) && Number.isFinite(b0) && a0 <= b0 && a1 > b1 ? 1 : 0;
    }
    if (fnName === 'ta.crossunder') {
      if (barIdx <= 0) return 0;
      const a0 = lookup((rawNames[0] || '').toLowerCase(), barIdx - 1, 0);
      const b0 = lookup((rawNames[1] || '').toLowerCase(), barIdx - 1, 0);
      const a1 = args[0];
      const b1 = args[1];
      return Number.isFinite(a0) && Number.isFinite(b0) && a0 >= b0 && a1 < b1 ? 1 : 0;
    }
    if (fnName === 'ta.atr') {
      const p = Math.max(1, Math.round(args[0] || 14));
      return getTaSeries('ta.atr', 'close', p)[barIdx] ?? NaN;
    }
    if (['ta.sma', 'ta.ema', 'ta.wma', 'ta.rsi', 'ta.stdev', 'ta.highest', 'ta.lowest'].includes(fnName)) {
      const srcKey = (rawNames[0] || 'close').toLowerCase();
      const p = Math.max(1, Math.round(args[1] || 14));
      return getTaSeries(fnName, srcKey, p)[barIdx] ?? NaN;
    }
    return NaN;
  };

  const outSeries: ChartOverlaySeries[] = [];
  let plotIdx = 0;
  let longCount = 0;
  let shortCount = 0;

  const lines = code.split(/\r?\n/);
  for (let li = 0; li < lines.length; li++) {
    const raw = lines[li].replace(/\/\/.*$/, '').trim();
    if (!raw) continue;
    if (/^(indicator|strategy)\s*\(/i.test(raw)) continue;

    // input.* declarations
    const inpMatch = raw.match(/^(?:var\s+)?([a-zA-Z_]\w*)\s*=\s*input\.(int|float|bool)\s*\(\s*([^,)]+)/i);
    if (inpMatch) {
      const varName = inpMatch[1].toLowerCase();
      const kind = inpMatch[2].toLowerCase();
      const defRaw = inpMatch[3].replace(/^defval\s*=\s*/i, '').trim();
      const val = kind === 'bool' ? (defRaw.toLowerCase() === 'true' ? 1 : 0) : Number(defRaw);
      inputs.set(varName, Number.isFinite(val) ? val : 0);
      vars.set(varName, new Array<number>(len).fill(Number.isFinite(val) ? val : 0));
      continue;
    }

    // plot(expr, title="...", color=..., linewidth=...)
    const plotMatch = raw.match(/^plot\s*\((.*)\)\s*$/i);
    if (plotMatch) {
      const args = splitTopLevelArgs(plotMatch[1]);
      if (!args.length) continue;
      const expr = args[0].replace(/^series\s*=\s*/i, '').trim();
      let title = `Plot ${plotIdx + 1}`;
      let colorRaw: string | undefined;
      for (let ai = 1; ai < args.length; ai++) {
        const a = args[ai];
        const tM = a.match(/^title\s*=\s*['"]([^'"]+)['"]/i) || (ai === 1 ? a.match(/^['"]([^'"]+)['"]$/) : null);
        if (tM) { title = tM[1]; continue; }
        const cM = a.match(/^color\s*=\s*(.+)$/i);
        if (cM) { colorRaw = cM[1].trim(); continue; }
        if (ai === 2 && !a.includes('=')) colorRaw = a;
      }
      const vals: Array<{ t: number; v: number }> = [];
      for (let i = 0; i < len; i++) {
        const v = evalExprAtBar(expr, i, lookup, callFn);
        if (Number.isFinite(v)) vals.push({ t: candles[i].t, v });
      }
      if (vals.length > 0) {
        outSeries.push({
          id: `pine:${scriptId}:p${plotIdx}`,
          label: `${header.title}: ${title}`,
          color: resolvePineColor(colorRaw, plotIdx),
          pane: header.overlay ? 'overlay' : 'sub',
          style: 'solid',
          points: vals,
        });
      }
      plotIdx++;
      continue;
    }

    // hline(level, title="...", color=...)
    const hlineMatch = raw.match(/^hline\s*\((.*)\)\s*$/i);
    if (hlineMatch) {
      const args = splitTopLevelArgs(hlineMatch[1]);
      const lvl = Number((args[0] || '').replace(/^price\s*=\s*/i, '').trim());
      if (Number.isFinite(lvl)) {
        let title = `${lvl}`;
        let colorRaw: string | undefined;
        for (let ai = 1; ai < args.length; ai++) {
          const a = args[ai];
          const tM = a.match(/^title\s*=\s*['"]([^'"]+)['"]/i);
          if (tM) title = tM[1];
          const cM = a.match(/^color\s*=\s*(.+)$/i);
          if (cM) colorRaw = cM[1].trim();
        }
        outSeries.push({
          id: `pine:${scriptId}:h${plotIdx}`,
          label: `${header.title}: ${title}`,
          color: resolvePineColor(colorRaw, plotIdx),
          pane: header.overlay ? 'overlay' : 'sub',
          style: 'dashed',
          points: [
            { t: candles[0].t, v: lvl },
            { t: candles[len - 1].t, v: lvl },
          ],
        });
        plotIdx++;
      }
      continue;
    }

    // Ignore strategy.* action counts cleanly for badge preview
    if (/strategy\.entry\s*\(/i.test(raw)) {
      if (/strategy\.short/i.test(raw)) shortCount++;
      else longCount++;
      continue;
    }
    if (/^(if\s+|else\b|strategy\.)/i.test(raw)) continue;

    // Variable assignment: varName = expr
    const assignMatch = raw.match(/^(?:(?:int|float|bool|var)\s+)?([a-zA-Z_]\w*)\s*=\s*(.+)$/);
    if (assignMatch) {
      const varName = assignMatch[1].toLowerCase();
      const expr = assignMatch[2].trim();
      const out = new Array<number>(len);
      try {
        for (let i = 0; i < len; i++) {
          out[i] = evalExprAtBar(expr, i, lookup, callFn);
        }
        vars.set(varName, out);
      } catch (e) {
        errors.push(`Line ${li + 1}: ${e instanceof Error ? e.message : 'Parse error'}`);
      }
      continue;
    }

    warnings.push(`Line ${li + 1} skipped: ${raw.slice(0, 48)}`);
  }

  return {
    title: header.title,
    overlay: header.overlay,
    kind: header.kind,
    series: outSeries,
    warnings,
    errors,
    entrySignals: { longCount, shortCount },
  };
}
