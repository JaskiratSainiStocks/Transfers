import {
  type BacktestChartMarker,
  type BacktestTrade,
  type ChartOverlaySeries,
  type OrderflowCandle,
  type OrderflowTimeframe,
  type TradeSnapshotContext,
} from './quantMath';
import { getFuturesSessionDayKey, getZoneParts } from '../components/chart/chartTimeAndSession';

export interface PineStrategyMeta {
  pineVersion: 5 | 6;
  strategyTitle: string;
  initialCapital: number;
  defaultQtyType: 'fixed' | 'percent_of_equity' | 'cash';
  defaultQtyValue: number;
  commissionType: 'cash_per_contract' | 'cash_per_order' | 'percent';
  commissionValue: number;
  slippageTicks: number;
  pyramiding: number;
  detectedInputs: Array<{ name: string; value: number | boolean | string; raw: string }>;
  detectedEntries: string[];
  detectedExits: string[];
  warnings: string[];
  isValid: boolean;
}

export interface PineV5V6ExecutionResult {
  meta: PineStrategyMeta;
  trades: BacktestTrade[];
  markers: BacktestChartMarker[];
  indicatorSeries: ChartOverlaySeries[];
}

// ---------------------------------------------------------------------------
// Tokenizer & AST Parser
// ---------------------------------------------------------------------------

type TokType =
  | 'num'
  | 'str'
  | 'id'
  | 'op'
  | 'lparen'
  | 'rparen'
  | 'lbrack'
  | 'rbrack'
  | 'comma'
  | 'qmark'
  | 'colon'
  | 'eq'
  | 'eof';

interface Tok {
  t: TokType;
  v: string;
}

function stripPineComment(line: string): string {
  let inQuote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === inQuote) inQuote = null;
    } else {
      if (ch === '"' || ch === "'") inQuote = ch;
      else if (ch === '/' && line[i + 1] === '/') return line.slice(0, i);
    }
  }
  return line;
}

function tokenizeExpr(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      let buf = '';
      while (i < n && src[i] !== q) {
        if (src[i] === '\\' && i + 1 < n) {
          buf += src[i + 1];
          i += 2;
        } else {
          buf += src[i++];
        }
      }
      if (i < n) i++;
      out.push({ t: 'str', v: buf });
      continue;
    }
    if (/\d/.test(ch) || (ch === '.' && /\d/.test(src[i + 1] || ''))) {
      let buf = '';
      while (i < n && /[\d.]/.test(src[i])) buf += src[i++];
      if ((src[i] === 'e' || src[i] === 'E') && /[+\-\d]/.test(src[i + 1] || '')) {
        buf += src[i++];
        if (src[i] === '+' || src[i] === '-') buf += src[i++];
        while (i < n && /\d/.test(src[i])) buf += src[i++];
      }
      out.push({ t: 'num', v: buf });
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      let buf = '';
      while (i < n && /[a-zA-Z0-9_.]/.test(src[i])) {
        if (src[i] === '.' && !/[a-zA-Z_]/.test(src[i + 1] || '')) break;
        buf += src[i++];
      }
      out.push({ t: 'id', v: buf });
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === '==' || two === '!=' || two === '<=' || two === '>=') {
      out.push({ t: 'op', v: two });
      i += 2;
      continue;
    }
    if (ch === '(') { out.push({ t: 'lparen', v: ch }); i++; continue; }
    if (ch === ')') { out.push({ t: 'rparen', v: ch }); i++; continue; }
    if (ch === '[') { out.push({ t: 'lbrack', v: ch }); i++; continue; }
    if (ch === ']') { out.push({ t: 'rbrack', v: ch }); i++; continue; }
    if (ch === ',') { out.push({ t: 'comma', v: ch }); i++; continue; }
    if (ch === '?') { out.push({ t: 'qmark', v: ch }); i++; continue; }
    if (ch === ':') { out.push({ t: 'colon', v: ch }); i++; continue; }
    if (ch === '=') { out.push({ t: 'eq', v: ch }); i++; continue; }
    if ('+-*/%<>!'.includes(ch)) {
      out.push({ t: 'op', v: ch });
      i++;
      continue;
    }
    i++;
  }
  out.push({ t: 'eof', v: '' });
  return out;
}

type ExprNode =
  | { kind: 'num'; v: number }
  | { kind: 'bool'; v: boolean }
  | { kind: 'str'; v: string }
  | { kind: 'na' }
  | { kind: 'id'; name: string }
  | { kind: 'unary'; op: string; arg: ExprNode }
  | { kind: 'bin'; op: string; left: ExprNode; right: ExprNode }
  | { kind: 'ternary'; cond: ExprNode; thenE: ExprNode; elseE: ExprNode }
  | { kind: 'index'; target: ExprNode; offset: ExprNode }
  | { kind: 'call'; name: string; posArgs: ExprNode[]; namedArgs: Record<string, ExprNode>; siteId: number };

let nextSiteId = 1;

class ExprParser {
  private toks: Tok[];
  private pos = 0;

  constructor(src: string) {
    this.toks = tokenizeExpr(src);
  }

  private peek(): Tok {
    return this.toks[this.pos] || { t: 'eof', v: '' };
  }

  private next(): Tok {
    return this.toks[this.pos++] || { t: 'eof', v: '' };
  }

  parse(): ExprNode {
    if (this.peek().t === 'eof') return { kind: 'na' };
    return this.parseTernary();
  }

  private parseTernary(): ExprNode {
    const cond = this.parseOr();
    if (this.peek().t === 'qmark') {
      this.next();
      const thenE = this.parseTernary();
      if (this.peek().t === 'colon') this.next();
      const elseE = this.parseTernary();
      return { kind: 'ternary', cond, thenE, elseE };
    }
    return cond;
  }

  private parseOr(): ExprNode {
    let left = this.parseAnd();
    while (this.peek().t === 'id' && this.peek().v.toLowerCase() === 'or') {
      this.next();
      const right = this.parseAnd();
      left = { kind: 'bin', op: 'or', left, right };
    }
    return left;
  }

  private parseAnd(): ExprNode {
    let left = this.parseNot();
    while (this.peek().t === 'id' && this.peek().v.toLowerCase() === 'and') {
      this.next();
      const right = this.parseNot();
      left = { kind: 'bin', op: 'and', left, right };
    }
    return left;
  }

  private parseNot(): ExprNode {
    const p = this.peek();
    if ((p.t === 'id' && p.v.toLowerCase() === 'not') || (p.t === 'op' && p.v === '!')) {
      this.next();
      return { kind: 'unary', op: 'not', arg: this.parseNot() };
    }
    return this.parseCmp();
  }

  private parseCmp(): ExprNode {
    let left = this.parseAdd();
    while (this.peek().t === 'op' && ['==', '!=', '<', '>', '<=', '>='].includes(this.peek().v)) {
      const op = this.next().v;
      const right = this.parseAdd();
      left = { kind: 'bin', op, left, right };
    }
    return left;
  }

  private parseAdd(): ExprNode {
    let left = this.parseMul();
    while (this.peek().t === 'op' && (this.peek().v === '+' || this.peek().v === '-')) {
      const op = this.next().v;
      const right = this.parseMul();
      left = { kind: 'bin', op, left, right };
    }
    return left;
  }

  private parseMul(): ExprNode {
    let left = this.parseUnary();
    while (this.peek().t === 'op' && (this.peek().v === '*' || this.peek().v === '/' || this.peek().v === '%')) {
      const op = this.next().v;
      const right = this.parseUnary();
      left = { kind: 'bin', op, left, right };
    }
    return left;
  }

  private parseUnary(): ExprNode {
    const p = this.peek();
    if (p.t === 'op' && (p.v === '-' || p.v === '+')) {
      this.next();
      return { kind: 'unary', op: p.v, arg: this.parseUnary() };
    }
    return this.parsePostfix();
  }

  private parsePostfix(): ExprNode {
    let node = this.parsePrimary();
    while (this.peek().t === 'lbrack') {
      this.next();
      const offset = this.parseTernary();
      if (this.peek().t === 'rbrack') this.next();
      node = { kind: 'index', target: node, offset };
    }
    return node;
  }

  private parsePrimary(): ExprNode {
    const p = this.peek();
    if (p.t === 'num') {
      this.next();
      return { kind: 'num', v: Number(p.v) };
    }
    if (p.t === 'str') {
      this.next();
      return { kind: 'str', v: p.v };
    }
    if (p.t === 'lparen') {
      this.next();
      const inner = this.parseTernary();
      if (this.peek().t === 'rparen') this.next();
      return inner;
    }
    if (p.t === 'id') {
      this.next();
      const rawName = p.v;
      const low = rawName.toLowerCase();
      if (low === 'true') return { kind: 'bool', v: true };
      if (low === 'false') return { kind: 'bool', v: false };
      if (low === 'na') return { kind: 'na' };
      if (this.peek().t === 'lparen') {
        this.next();
        const posArgs: ExprNode[] = [];
        const namedArgs: Record<string, ExprNode> = {};
        if (this.peek().t !== 'rparen') {
          while (this.peek().t !== 'eof' && this.peek().t !== 'rparen') {
            // Check named argument: id = expr
            if (this.peek().t === 'id' && this.toks[this.pos + 1]?.t === 'eq') {
              const argName = this.next().v.toLowerCase();
              this.next(); // consume '='
              namedArgs[argName] = this.parseTernary();
            } else {
              posArgs.push(this.parseTernary());
            }
            if (this.peek().t === 'comma') this.next();
            else break;
          }
        }
        if (this.peek().t === 'rparen') this.next();
        return { kind: 'call', name: low, posArgs, namedArgs, siteId: nextSiteId++ };
      }
      return { kind: 'id', name: low };
    }
    this.next();
    return { kind: 'na' };
  }
}

// ---------------------------------------------------------------------------
// Statement AST
// ---------------------------------------------------------------------------

type StmtNode =
  | { kind: 'assign'; target: string; isVar: boolean; isReassign: boolean; expr: ExprNode }
  | { kind: 'tupleAssign'; targets: string[]; expr: ExprNode }
  | { kind: 'expr'; expr: ExprNode }
  | { kind: 'if'; branches: Array<{ cond: ExprNode | null; body: StmtNode[] }> };

interface IndentedLine {
  indent: number;
  text: string;
}

function getIndent(raw: string): number {
  let col = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === ' ') col += 1;
    else if (raw[i] === '\t') col += 4;
    else break;
  }
  return col;
}

function countParenBalance(s: string): number {
  let d = 0;
  let inQ: '"' | "'" | null = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQ) {
      if (ch === '\\') { i++; continue; }
      if (ch === inQ) inQ = null;
    } else {
      if (ch === '"' || ch === "'") inQ = ch;
      else if (ch === '(' || ch === '[') d++;
      else if (ch === ')' || ch === ']') d--;
    }
  }
  return d;
}

function preprocessLines(code: string): IndentedLine[] {
  const rawLines = code.split(/\r?\n/);
  const joined: IndentedLine[] = [];
  let parenDepth = 0;
  let pendingCont = false;

  for (const raw of rawLines) {
    const cleaned = stripPineComment(raw);
    if (!cleaned.trim()) continue;
    const indent = getIndent(cleaned);
    const trimmed = cleaned.trim();

    if (joined.length > 0 && (parenDepth > 0 || pendingCont)) {
      joined[joined.length - 1].text += ' ' + trimmed;
      parenDepth += countParenBalance(trimmed);
      pendingCont = /[,\+\-\*\/%?:]$|\b(?:and|or)$/i.test(trimmed);
    } else {
      joined.push({ indent, text: trimmed });
      parenDepth = countParenBalance(trimmed);
      pendingCont = /[,\+\-\*\/%?:]$|\b(?:and|or)$/i.test(trimmed);
    }
  }
  return joined;
}

const DECL_PREFIX_RE = /^(?:(?:varip|var|const|simple|series)\s+)*(?:(?:int|float|bool|string|color|line|label|table|box|array<[^>]+>|map<[^>]+>)\s+)?/i;

function splitTopLevelAssign(line: string): { lhs: string; op: '=' | ':='; rhs: string } | null {
  let depth = 0;
  let inQ: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQ) {
      if (ch === '\\') { i++; continue; }
      if (ch === inQ) inQ = null;
      continue;
    }
    if (ch === '"' || ch === "'") { inQ = ch; continue; }
    if (ch === '(' || ch === '[') { depth++; continue; }
    if (ch === ')' || ch === ']') { depth = Math.max(0, depth - 1); continue; }
    if (depth === 0) {
      if (ch === ':' && line[i + 1] === '=') {
        return { lhs: line.slice(0, i).trim(), op: ':=', rhs: line.slice(i + 2).trim() };
      }
      if (ch === '=' && line[i - 1] !== '=' && line[i - 1] !== '!' && line[i - 1] !== '<' && line[i - 1] !== '>' && line[i + 1] !== '=') {
        return { lhs: line.slice(0, i).trim(), op: '=', rhs: line.slice(i + 1).trim() };
      }
    }
  }
  return null;
}

function parseSingleLineStmt(text: string): StmtNode | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  // Skip PineScript v5/v6 user-defined indicator/plot/import/export declarations
  if (/^(?:import|export|type|method|library)\b/i.test(trimmed)) return null;

  // Tuple assignment: [a, b, c] = expr
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx > 1) {
      const rest = trimmed.slice(closeIdx + 1).trim();
      if (rest.startsWith('=') && !rest.startsWith('==')) {
        const targets = trimmed
          .slice(1, closeIdx)
          .split(',')
          .map((t) => t.trim().toLowerCase())
          .filter((t) => /^[a-z_][a-z0-9_]*$/.test(t));
        const rhs = rest.slice(1).trim();
        return { kind: 'tupleAssign', targets, expr: new ExprParser(rhs).parse() };
      }
    }
  }

  // Inline `if cond strategy.entry(...)`
  const inlineIfM = /^if\s+(.+?)\s+(strategy\.[a-z_.]+\s*\(.*\))$/i.exec(trimmed);
  if (inlineIfM) {
    return {
      kind: 'if',
      branches: [
        {
          cond: new ExprParser(inlineIfM[1]).parse(),
          body: [{ kind: 'expr', expr: new ExprParser(inlineIfM[2]).parse() }],
        },
      ],
    };
  }

  const assign = splitTopLevelAssign(trimmed);
  if (assign) {
    const isVar = /^(?:varip|var)\b/i.test(assign.lhs);
    const cleanedLhs = assign.lhs.replace(DECL_PREFIX_RE, '').trim();
    if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(cleanedLhs)) {
      return {
        kind: 'assign',
        target: cleanedLhs.toLowerCase(),
        isVar,
        isReassign: assign.op === ':=',
        expr: new ExprParser(assign.rhs).parse(),
      };
    }
  }

  return { kind: 'expr', expr: new ExprParser(trimmed).parse() };
}

function parseBlock(lines: IndentedLine[], startIdx: number, minIndent: number): { stmts: StmtNode[]; nextIdx: number } {
  const stmts: StmtNode[] = [];
  let i = startIdx;

  while (i < lines.length) {
    const line = lines[i];
    if (line.indent < minIndent) break;

    const ifM = /^if\b\s*(.*)$/i.exec(line.text);
    const hasInlineAction = ifM && /\bstrategy\.[a-z_.]+\s*\(/i.test(ifM[1]) && (i + 1 >= lines.length || lines[i + 1].indent <= line.indent);
    if (ifM && !hasInlineAction) {
      const branches: Array<{ cond: ExprNode | null; body: StmtNode[] }> = [];
      const baseIndent = line.indent;
      const condExpr = new ExprParser(ifM[1]).parse();
      i += 1;
      if (i < lines.length && lines[i].indent > baseIndent) {
        const sub = parseBlock(lines, i, lines[i].indent);
        branches.push({ cond: condExpr, body: sub.stmts });
        i = sub.nextIdx;
      } else {
        branches.push({ cond: condExpr, body: [] });
      }

      while (i < lines.length && lines[i].indent === baseIndent) {
        const elseIfM = /^else\s+if\b\s*(.*)$/i.exec(lines[i].text);
        const elseM = /^else\b\s*(.*)$/i.exec(lines[i].text);
        if (elseIfM) {
          const eCond = new ExprParser(elseIfM[1]).parse();
          i += 1;
          if (i < lines.length && lines[i].indent > baseIndent) {
            const sub = parseBlock(lines, i, lines[i].indent);
            branches.push({ cond: eCond, body: sub.stmts });
            i = sub.nextIdx;
          } else {
            branches.push({ cond: eCond, body: [] });
          }
        } else if (elseM) {
          const inlineBody = elseM[1].trim();
          i += 1;
          if (inlineBody) {
            const s = parseSingleLineStmt(inlineBody);
            branches.push({ cond: null, body: s ? [s] : [] });
          } else if (i < lines.length && lines[i].indent > baseIndent) {
            const sub = parseBlock(lines, i, lines[i].indent);
            branches.push({ cond: null, body: sub.stmts });
            i = sub.nextIdx;
          } else {
            branches.push({ cond: null, body: [] });
          }
        } else {
          break;
        }
      }
      stmts.push({ kind: 'if', branches });
      continue;
    }

    // Ignore function definitions (simple skip of indented body so they don't crash parser)
    if (/^[a-zA-Z_][a-zA-Z0-9_]*\s*\([^)]*\)\s*=>/.test(line.text)) {
      const fnIndent = line.indent;
      i += 1;
      while (i < lines.length && lines[i].indent > fnIndent) i += 1;
      continue;
    }

    // Skip `switch` / `for` header lines safely if indented
    if (/^(?:switch|for|while)\b/i.test(line.text)) {
      const blkIndent = line.indent;
      i += 1;
      while (i < lines.length && lines[i].indent > blkIndent) i += 1;
      continue;
    }

    const parsed = parseSingleLineStmt(line.text);
    if (parsed) stmts.push(parsed);
    i += 1;
  }

  return { stmts, nextIdx: i };
}

// ---------------------------------------------------------------------------
// Header Extraction (PineScript v5 & v6)
// ---------------------------------------------------------------------------

function extractStrategyHeader(code: string): PineStrategyMeta {
  const versionM = /\/\/@version\s*=\s*([56])/i.exec(code);
  const pineVersion: 5 | 6 = versionM && versionM[1] === '6' ? 6 : 5;

  const stratCallM = /\bstrategy\s*\(([\s\S]*?)\)/i.exec(code);
  let strategyTitle = 'PineScript Strategy';
  let initialCapital = 100_000;
  let defaultQtyType: PineStrategyMeta['defaultQtyType'] = 'fixed';
  let defaultQtyValue = 1;
  let commissionType: PineStrategyMeta['commissionType'] = 'cash_per_contract';
  let commissionValue = 0;
  let slippageTicks = 0;
  let pyramiding = 0;

  if (stratCallM) {
    const rawArgs = stratCallM[1];
    // Extract first positional title or title="..."
    const titleNamed = /\btitle\s*=\s*["']([^"']+)["']/i.exec(rawArgs);
    const titlePos = /^\s*["']([^"']+)["']/.exec(rawArgs);
    if (titleNamed) strategyTitle = titleNamed[1].trim();
    else if (titlePos) strategyTitle = titlePos[1].trim();

    const capM = /\binitial_capital\s*=\s*([0-9]+(?:\.[0-9]+)?)/i.exec(rawArgs);
    if (capM) initialCapital = Math.max(100, Number(capM[1]) || 100_000);

    const qtyTypeM = /\bdefault_qty_type\s*=\s*strategy\.([a-z_]+)/i.exec(rawArgs);
    if (qtyTypeM) {
      const qt = qtyTypeM[1].toLowerCase();
      if (qt === 'percent_of_equity') defaultQtyType = 'percent_of_equity';
      else if (qt === 'cash') defaultQtyType = 'cash';
      else defaultQtyType = 'fixed';
    }

    const qtyValM = /\bdefault_qty_value\s*=\s*([0-9]+(?:\.[0-9]+)?)/i.exec(rawArgs);
    if (qtyValM) defaultQtyValue = Math.max(0.0001, Number(qtyValM[1]) || 1);

    const commTypeM = /\bcommission_type\s*=\s*strategy\.commission\.([a-z_]+)/i.exec(rawArgs);
    if (commTypeM) {
      const ct = commTypeM[1].toLowerCase();
      if (ct === 'percent') commissionType = 'percent';
      else if (ct === 'cash_per_order') commissionType = 'cash_per_order';
      else commissionType = 'cash_per_contract';
    }

    const commValM = /\bcommission_value\s*=\s*([0-9]+(?:\.[0-9]+)?)/i.exec(rawArgs);
    if (commValM) commissionValue = Math.max(0, Number(commValM[1]) || 0);

    const slipM = /\bslippage\s*=\s*([0-9]+(?:\.[0-9]+)?)/i.exec(rawArgs);
    if (slipM) slippageTicks = Math.max(0, Number(slipM[1]) || 0);

    const pyrM = /\bpyramiding\s*=\s*([0-9]+)/i.exec(rawArgs);
    if (pyrM) pyramiding = Math.max(0, Math.round(Number(pyrM[1]) || 0));
  }

  const detectedInputs: PineStrategyMeta['detectedInputs'] = [];
  const inputRe = /\b([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*input(?:\.(int|float|bool|string|source))?\s*\(\s*([^,\)]+)/gi;
  let im: RegExpExecArray | null;
  while ((im = inputRe.exec(code)) !== null) {
    const rawVal = im[3].replace(/^\s*defval\s*=\s*/i, '').trim();
    const unq = rawVal.replace(/^["']|["']$/g, '');
    let value: number | boolean | string = unq;
    if (unq.toLowerCase() === 'true') value = true;
    else if (unq.toLowerCase() === 'false') value = false;
    else if (/^-?\d+(?:\.\d+)?$/.test(unq)) value = Number(unq);
    detectedInputs.push({ name: im[1], value, raw: rawVal });
  }

  const detectedEntries: string[] = [];
  const entryRe = /strategy\.entry\s*\([^)]*\)/gi;
  let em: RegExpExecArray | null;
  while ((em = entryRe.exec(code)) !== null) detectedEntries.push(em[0]);

  const detectedExits: string[] = [];
  const exitRe = /strategy\.(?:exit|close|close_all)\s*\([^)]*\)/gi;
  let xm: RegExpExecArray | null;
  while ((xm = exitRe.exec(code)) !== null) detectedExits.push(xm[0]);

  const warnings: string[] = [];
  if (!code.trim()) {
    warnings.push('Paste a PineScript v5 or v6 strategy to run.');
  } else if (detectedEntries.length === 0) {
    warnings.push('No strategy.entry(...) call detected. Add strategy.entry("Long", strategy.long) or strategy.short.');
  }

  return {
    pineVersion,
    strategyTitle,
    initialCapital,
    defaultQtyType,
    defaultQtyValue,
    commissionType,
    commissionValue,
    slippageTicks,
    pyramiding,
    detectedInputs,
    detectedEntries,
    detectedExits,
    warnings,
    isValid: code.trim().length > 0 && detectedEntries.length > 0,
  };
}

export function inspectPineV5V6Script(code: string): PineStrategyMeta {
  return extractStrategyHeader(code);
}

// ---------------------------------------------------------------------------
// Value Helpers & Stateful TA Series Tracker
// ---------------------------------------------------------------------------

type PineVal = number | boolean | string | null | PineVal[];

function toNum(v: PineVal): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string') {
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

function toBool(v: PineVal): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) && v !== 0;
  if (typeof v === 'string') return v.length > 0 && v.toLowerCase() !== 'false';
  return false;
}

function isNaVal(v: PineVal): boolean {
  return v === null || v === undefined || (typeof v === 'number' && !Number.isFinite(v));
}

function getTickSizeForSymbol(symbol: string): number {
  const s = symbol.toUpperCase();
  if (s === 'BTC' || s === 'ETH') return 0.5;
  if (s === 'GC') return 0.1;
  return 0.25;
}

export interface RunPineV5V6Params {
  symbol: string;
  timeframe: OrderflowTimeframe;
  startDate: string;
  endDate: string;
  candles: OrderflowCandle[];
  pointMultiplier: number;
  pineCode: string;
  greeksLookup?: (ts: number) => {
    net_gex?: number | null;
    net_dex?: number | null;
    net_vanna?: number | null;
    net_charm?: number | null;
    net_vega?: number | null;
    net_theta?: number | null;
    atm_delta?: number | null;
    iv_pct?: number | null;
    vix?: number | null;
    call_wall_nq?: number | null;
    put_wall_nq?: number | null;
    gamma_flip_nq?: number | null;
  } | null;
}

export function runPineV5V6Backtest(params: RunPineV5V6Params): PineV5V6ExecutionResult {
  const { symbol, candles, pointMultiplier, pineCode, greeksLookup } = params;
  nextSiteId = 1;
  const meta = extractStrategyHeader(pineCode);
  const trades: BacktestTrade[] = [];
  const markers: BacktestChartMarker[] = [];

  if (!meta.isValid || candles.length < 2) {
    return { meta, trades, markers, indicatorSeries: [] };
  }

  const lines = preprocessLines(pineCode);
  const ast = parseBlock(lines, 0, 0).stmts;
  const tickSize = getTickSizeForSymbol(symbol);
  const slippagePts = meta.slippageTicks * tickSize;

  // Per-bar series storage for variables & call-site TA states
  const varHistory = new Map<string, PineVal[]>();
  const varCurrent = new Map<string, PineVal>();
  const varDeclaredPersistent = new Set<string>();
  const siteHistory = new Map<number, number[]>();
  const siteHistoryB = new Map<number, number[]>(); // secondary series (e.g. crossunder b, rma state)
  const siteMeta = new Map<number, { ema?: number; rma?: number; rsiGain?: number; rsiLoss?: number; barsSince?: number; lastValWhen?: number[] }>();
  const builtinSeriesHist: Record<string, number[]> = {
    open: [],
    high: [],
    low: [],
    close: [],
    volume: [],
    hl2: [],
    hlc3: [],
    ohlc4: [],
    hlcc4: [],
    vwap: [],
    delta: [],
    cvd: [],
  };

  // Optional indicator plot capture for overlay metadata
  const trackedOverlays = new Map<string, ChartOverlaySeries>();
  const overlayColors = ['#38bdf8', '#f59e0b', '#a855f7', '#22c55e', '#f43f5e', '#14b8a6'];
  let overlayColorIdx = 0;

  // Position & strategy state
  interface OpenExitSpec {
    id: string;
    fromEntry: string;
    stopPrice: number | null;
    limitPrice: number | null;
    lossTicks: number | null;
    profitTicks: number | null;
    trailPoints: number | null;
    trailOffsetTicks: number | null;
    trailActivated: boolean;
    trailHighWater: number | null;
  }

  interface OpenPosition {
    tradeId: string;
    entryId: string;
    side: 'LONG' | 'SHORT';
    qty: number;
    entryTime: number;
    entryPrice: number;
    maePoints: number;
    mfePoints: number;
    entryContext: TradeSnapshotContext;
    netGex: number | null;
    netDex: number | null;
    delta: number;
  }

  let openPos: OpenPosition | null = null;
  let exitSpecs: OpenExitSpec[] = [];
  let runningEquity = meta.initialCapital;
  let closedNetProfit = 0;
  let riskMaxIntradayLossDollars: number | null = null;
  let riskMaxIntradayLossPct: number | null = null;
  let riskMaxPosSize: number | null = null;
  let riskMaxFilledOrders: number | null = null;
  let riskMaxConsLossDays: number | null = null;
  let riskCurDay = '';
  let dayStartEquity = meta.initialCapital;
  let dayRealizedPnl = 0;
  let dayFilledOrders = 0;
  let consLossDays = 0;
  let runHalted = false;

  // Session accumulators
  let curSessDay = '';
  let cumV = 0;
  let cumPV = 0;
  let cvd = 0;

  const computeQty = (price: number, explicitQty?: number): number => {
    let q = explicitQty !== undefined && Number.isFinite(explicitQty) && explicitQty > 0
      ? explicitQty
      : meta.defaultQtyValue;
    if (explicitQty === undefined) {
      if (meta.defaultQtyType === 'percent_of_equity') {
        const notional = Math.max(0, runningEquity) * (meta.defaultQtyValue / 100);
        q = price > 0 ? Math.max(0.01, Math.floor((notional / (price * pointMultiplier)) * 100) / 100) : 1;
        if (q < 1 && pointMultiplier >= 1) q = 1;
      } else if (meta.defaultQtyType === 'cash') {
        q = price > 0 ? Math.max(0.01, Math.floor((meta.defaultQtyValue / (price * pointMultiplier)) * 100) / 100) : 1;
        if (q < 1 && pointMultiplier >= 1) q = 1;
      }
    }
    if (riskMaxPosSize !== null) q = Math.min(q, riskMaxPosSize);
    return Math.max(0.0001, Number(q.toFixed(4)));
  };

  const computeRoundTripComm = (qty: number, entryPx: number, exitPx: number): number => {
    if (meta.commissionValue <= 0) return 0;
    if (meta.commissionType === 'cash_per_order') return meta.commissionValue * 2;
    if (meta.commissionType === 'percent') {
      const pct = meta.commissionValue / 100;
      return (entryPx + exitPx) * qty * pointMultiplier * pct;
    }
    return meta.commissionValue * qty * 2;
  };

  const closePosition = (rawExitPx: number, exitTime: number, reason: BacktestTrade['reason'], exitCtx?: TradeSnapshotContext) => {
    if (!openPos) return;
    const filledExit = openPos.side === 'LONG' ? rawExitPx - slippagePts : rawExitPx + slippagePts;
    const pts = openPos.side === 'LONG' ? filledExit - openPos.entryPrice : openPos.entryPrice - filledExit;
    const comm = computeRoundTripComm(openPos.qty, openPos.entryPrice, filledExit);
    const dollars = pts * openPos.qty * pointMultiplier - comm;

    const matchedExit = exitSpecs.find((s) => !s.fromEntry || s.fromEntry === openPos!.entryId);
    const slTicks = matchedExit?.lossTicks ?? null;
    const tpTicks = matchedExit?.profitTicks ?? null;

    trades.push({
      id: openPos.tradeId,
      side: openPos.side,
      qty: openPos.qty,
      entryTime: openPos.entryTime,
      exitTime,
      entryPrice: Number(openPos.entryPrice.toFixed(2)),
      exitPrice: Number(filledExit.toFixed(2)),
      pnlPoints: Number(pts.toFixed(2)),
      pnlDollars: Number(dollars.toFixed(2)),
      returnPct: Number(((dollars / Math.max(meta.initialCapital, 1)) * 100).toFixed(2)),
      slTicks: slTicks ?? undefined,
      tpTicks: tpTicks ?? undefined,
      tickSize,
      reason,
      netGexAtEntry: openPos.netGex,
      netDexAtEntry: openPos.netDex,
      deltaAtEntry: openPos.delta,
      maePoints: Number(openPos.maePoints.toFixed(2)),
      mfePoints: Number(openPos.mfePoints.toFixed(2)),
      commissionPaid: Number(comm.toFixed(2)),
      slippagePoints: Number((slippagePts * 2).toFixed(2)),
      entryContext: openPos.entryContext,
      exitContext: exitCtx,
    });
    runningEquity += dollars;
    closedNetProfit += dollars;
    dayRealizedPnl += dollars;
    dayFilledOrders += 1;
    markers.push({ time: exitTime, price: filledExit, side: 'EXIT', label: reason, tradeId: openPos.tradeId });
    openPos = null;
    exitSpecs = [];
  };

  // Current bar context
  let barIdx = 0;
  let barSnapshot: TradeSnapshotContext = {};
  let curBuiltins: Record<string, PineVal> = {};

  const isRiskAllowed = (): boolean => {
    if (runHalted) return false;
    if (riskMaxIntradayLossDollars !== null && dayRealizedPnl <= -riskMaxIntradayLossDollars) return false;
    if (riskMaxIntradayLossPct !== null && dayRealizedPnl <= -(Math.max(dayStartEquity, 1) * riskMaxIntradayLossPct) / 100) return false;
    if (riskMaxFilledOrders !== null && dayFilledOrders >= riskMaxFilledOrders) return false;
    return true;
  };

  const getHistVal = (name: string, offset: number): PineVal => {
    if (offset < 0) return null;
    const low = name.toLowerCase();
    if (low in builtinSeriesHist) {
      const arr = builtinSeriesHist[low];
      const idx = arr.length - 1 - offset;
      return idx >= 0 ? arr[idx] : null;
    }
    if (offset === 0 && varCurrent.has(low)) return varCurrent.get(low) ?? null;
    const arr = varHistory.get(low);
    if (!arr) return offset === 0 ? (curBuiltins[low] ?? null) : null;
    const idx = arr.length - 1 - offset;
    return idx >= 0 ? arr[idx] : null;
  };

  const pushSiteVal = (siteId: number, val: number): number => {
    let arr = siteHistory.get(siteId);
    if (!arr) { arr = []; siteHistory.set(siteId, arr); }
    arr.push(val);
    if (arr.length > 500) arr.shift();
    return val;
  };

  const pushSiteB = (siteId: number, val: number): number => {
    let arr = siteHistoryB.get(siteId);
    if (!arr) { arr = []; siteHistoryB.set(siteId, arr); }
    arr.push(val);
    if (arr.length > 500) arr.shift();
    return val;
  };

  const getSiteArr = (siteId: number): number[] => {
    let arr = siteHistory.get(siteId);
    if (!arr) { arr = []; siteHistory.set(siteId, arr); }
    return arr;
  };

  const getArg = (node: Extract<ExprNode, { kind: 'call' }>, pos: number, names: string[]): ExprNode | undefined => {
    for (const nm of names) {
      if (node.namedArgs[nm] !== undefined) return node.namedArgs[nm];
    }
    return node.posArgs[pos];
  };

  const evalExpr = (node: ExprNode, offsetOverride = 0): PineVal => {
    switch (node.kind) {
      case 'num': return node.v;
      case 'bool': return node.v;
      case 'str': return node.v;
      case 'na': return null;
      case 'id': {
        const n = node.name;
        if (n === 'strategy.long') return 'LONG';
        if (n === 'strategy.short') return 'SHORT';
        if (n === 'strategy.fixed') return 'fixed';
        if (n === 'strategy.percent_of_equity') return 'percent_of_equity';
        if (n === 'strategy.cash') return 'cash';
        if (n === 'bar_index') return barIdx - offsetOverride;
        if (n === 'last_bar_index') return candles.length - 1;
        if (n === 'syminfo.mintick') return tickSize;
        if (n === 'syminfo.pointvalue') return pointMultiplier;
        if (n === 'barstate.isconfirmed' || n === 'barstate.isrealtime') return true;
        if (n === 'barstate.isfirst') return barIdx === 0;
        if (n === 'barstate.islast') return barIdx === candles.length - 1;
        if (n === 'strategy.position_size') return openPos ? (openPos.side === 'LONG' ? openPos.qty : -openPos.qty) : 0;
        if (n === 'strategy.position_avg_price') return openPos ? openPos.entryPrice : NaN;
        if (n === 'strategy.equity') return runningEquity;
        if (n === 'strategy.netprofit') return closedNetProfit;
        if (n === 'strategy.closedtrades') return trades.length;
        if (n === 'strategy.opentrades') return openPos ? 1 : 0;
        if (n === 'ta.vwap') return getHistVal('vwap', offsetOverride);
        if (offsetOverride > 0) return getHistVal(n, offsetOverride);
        if (varCurrent.has(n)) return varCurrent.get(n) ?? null;
        if (n in curBuiltins) return curBuiltins[n];
        return null;
      }
      case 'index': {
        const off = Math.max(0, Math.round(toNum(evalExpr(node.offset, 0)) || 0));
        if (node.target.kind === 'id') {
          return getHistVal(node.target.name, off + offsetOverride);
        }
        return evalExpr(node.target, off + offsetOverride);
      }
      case 'unary': {
        if (node.op === 'not') return !toBool(evalExpr(node.arg, offsetOverride));
        const x = toNum(evalExpr(node.arg, offsetOverride));
        return node.op === '-' ? -x : x;
      }
      case 'ternary': {
        return toBool(evalExpr(node.cond, offsetOverride))
          ? evalExpr(node.thenE, offsetOverride)
          : evalExpr(node.elseE, offsetOverride);
      }
      case 'bin': {
        if (node.op === 'and') return toBool(evalExpr(node.left, offsetOverride)) && toBool(evalExpr(node.right, offsetOverride));
        if (node.op === 'or') return toBool(evalExpr(node.left, offsetOverride)) || toBool(evalExpr(node.right, offsetOverride));
        const lv = evalExpr(node.left, offsetOverride);
        const rv = evalExpr(node.right, offsetOverride);
        if (node.op === '==' && typeof lv === 'string' && typeof rv === 'string') return lv === rv;
        if (node.op === '!=' && typeof lv === 'string' && typeof rv === 'string') return lv !== rv;
        const l = toNum(lv);
        const r = toNum(rv);
        if (!Number.isFinite(l) || !Number.isFinite(r)) {
          if (node.op === '!=') return true;
          return false;
        }
        switch (node.op) {
          case '+': return l + r;
          case '-': return l - r;
          case '*': return l * r;
          case '/': return Math.abs(r) > 1e-12 ? l / r : NaN;
          case '%': return Math.abs(r) > 1e-12 ? l % r : NaN;
          case '==': return Math.abs(l - r) < 1e-9;
          case '!=': return Math.abs(l - r) >= 1e-9;
          case '<': return l < r;
          case '>': return l > r;
          case '<=': return l <= r;
          case '>=': return l >= r;
          default: return NaN;
        }
      }
      case 'call':
        return evalCall(node, offsetOverride);
    }
  };

  const evalCall = (node: Extract<ExprNode, { kind: 'call' }>, offsetOverride: number): PineVal => {
    const fn = node.name;
    const sid = node.siteId;

    // Input calls -> return defval
    if (fn === 'input' || fn.startsWith('input.')) {
      const def = getArg(node, 0, ['defval']);
      return def ? evalExpr(def, 0) : null;
    }

    // Core helpers
    if (fn === 'nz') {
      const x = evalExpr(node.posArgs[0] || { kind: 'na' }, offsetOverride);
      const rep = node.posArgs[1] ? evalExpr(node.posArgs[1], offsetOverride) : 0;
      return isNaVal(x) ? rep : x;
    }
    if (fn === 'na') {
      return isNaVal(evalExpr(node.posArgs[0] || { kind: 'na' }, offsetOverride));
    }
    if (fn === 'fixnan') {
      const x = toNum(evalExpr(node.posArgs[0] || { kind: 'na' }, offsetOverride));
      const arr = getSiteArr(sid);
      const val = Number.isFinite(x) ? x : (arr.length ? arr[arr.length - 1] : NaN);
      return pushSiteVal(sid, val);
    }

    // Math functions
    if (fn.startsWith('math.') || ['abs', 'max', 'min', 'round', 'floor', 'ceil', 'sqrt', 'pow'].includes(fn)) {
      const m = fn.replace(/^math\./, '');
      const a = node.posArgs[0] ? toNum(evalExpr(node.posArgs[0], offsetOverride)) : NaN;
      const b = node.posArgs[1] ? toNum(evalExpr(node.posArgs[1], offsetOverride)) : NaN;
      if (m === 'abs') return Math.abs(a);
      if (m === 'max') return Math.max(...node.posArgs.map((p) => toNum(evalExpr(p, offsetOverride))));
      if (m === 'min') return Math.min(...node.posArgs.map((p) => toNum(evalExpr(p, offsetOverride))));
      if (m === 'avg') {
        const vals = node.posArgs.map((p) => toNum(evalExpr(p, offsetOverride))).filter(Number.isFinite);
        return vals.length ? vals.reduce((s, x) => s + x, 0) / vals.length : NaN;
      }
      if (m === 'round') return Number.isFinite(b) ? Number(a.toFixed(Math.max(0, Math.round(b)))) : Math.round(a);
      if (m === 'floor') return Math.floor(a);
      if (m === 'ceil') return Math.ceil(a);
      if (m === 'sqrt') return Math.sqrt(Math.max(0, a));
      if (m === 'pow') return Math.pow(a, b);
      if (m === 'log') return Math.log(a);
      if (m === 'exp') return Math.exp(a);
      if (m === 'sign') return Math.sign(a);
    }

    // TA indicators (stateful per call site)
    if (fn.startsWith('ta.')) {
      const op = fn.slice(3);
      if (op === 'vwap') {
        return getHistVal('vwap', offsetOverride);
      }
      if (op === 'sma') {
        const src = toNum(evalExpr(getArg(node, 0, ['source']) || { kind: 'id', name: 'close' }, offsetOverride));
        const len = Math.max(1, Math.round(toNum(evalExpr(getArg(node, 1, ['length']) || { kind: 'num', v: 14 }, 0)) || 14));
        const arr = getSiteArr(sid);
        if (offsetOverride === 0) { arr.push(src); if (arr.length > 500) arr.shift(); }
        if (arr.length < len) return NaN;
        let sum = 0;
        for (let k = arr.length - len; k < arr.length; k++) {
          if (!Number.isFinite(arr[k])) return NaN;
          sum += arr[k];
        }
        return sum / len;
      }
      if (op === 'ema') {
        const src = toNum(evalExpr(getArg(node, 0, ['source']) || { kind: 'id', name: 'close' }, 0));
        const len = Math.max(1, Math.round(toNum(evalExpr(getArg(node, 1, ['length']) || { kind: 'num', v: 14 }, 0)) || 14));
        let st = siteMeta.get(sid);
        if (!st) { st = {}; siteMeta.set(sid, st); }
        const alpha = 2 / (len + 1);
        if (offsetOverride === 0 && Number.isFinite(src)) {
          st.ema = st.ema === undefined ? src : src * alpha + st.ema * (1 - alpha);
          pushSiteVal(sid, st.ema);
        }
        const arr = getSiteArr(sid);
        const idx = arr.length - 1 - offsetOverride;
        return idx >= 0 ? arr[idx] : NaN;
      }
      if (op === 'rma') {
        const src = toNum(evalExpr(getArg(node, 0, ['source']) || { kind: 'id', name: 'close' }, 0));
        const len = Math.max(1, Math.round(toNum(evalExpr(getArg(node, 1, ['length']) || { kind: 'num', v: 14 }, 0)) || 14));
        let st = siteMeta.get(sid);
        if (!st) { st = {}; siteMeta.set(sid, st); }
        if (offsetOverride === 0 && Number.isFinite(src)) {
          st.rma = st.rma === undefined ? src : (st.rma * (len - 1) + src) / len;
          pushSiteVal(sid, st.rma);
        }
        const arr = getSiteArr(sid);
        const idx = arr.length - 1 - offsetOverride;
        return idx >= 0 ? arr[idx] : NaN;
      }
      if (op === 'wma') {
        const src = toNum(evalExpr(getArg(node, 0, ['source']) || { kind: 'id', name: 'close' }, 0));
        const len = Math.max(1, Math.round(toNum(evalExpr(getArg(node, 1, ['length']) || { kind: 'num', v: 14 }, 0)) || 14));
        const arr = getSiteArr(sid);
        if (offsetOverride === 0) { arr.push(src); if (arr.length > 500) arr.shift(); }
        if (arr.length < len) return NaN;
        let num = 0;
        let den = 0;
        for (let k = 0; k < len; k++) {
          const v = arr[arr.length - len + k];
          if (!Number.isFinite(v)) return NaN;
          const w = k + 1;
          num += v * w;
          den += w;
        }
        return num / den;
      }
      if (op === 'vwma') {
        const src = toNum(evalExpr(getArg(node, 0, ['source']) || { kind: 'id', name: 'close' }, 0));
        const vol = toNum(getHistVal('volume', 0));
        const len = Math.max(1, Math.round(toNum(evalExpr(getArg(node, 1, ['length']) || { kind: 'num', v: 14 }, 0)) || 14));
        const pvArr = getSiteArr(sid);
        if (offsetOverride === 0) {
          pvArr.push(src * vol); if (pvArr.length > 500) pvArr.shift();
          pushSiteB(sid, vol);
        }
        const vArr = siteHistoryB.get(sid) || [];
        if (pvArr.length < len || vArr.length < len) return NaN;
        let pvS = 0; let vS = 0;
        for (let k = 1; k <= len; k++) {
          pvS += pvArr[pvArr.length - k];
          vS += vArr[vArr.length - k];
        }
        return vS > 0 ? pvS / vS : NaN;
      }
      if (op === 'rsi') {
        const src = toNum(evalExpr(getArg(node, 0, ['source']) || { kind: 'id', name: 'close' }, 0));
        const len = Math.max(1, Math.round(toNum(evalExpr(getArg(node, 1, ['length']) || { kind: 'num', v: 14 }, 0)) || 14));
        const srcArr = siteHistoryB.get(sid) || [];
        let st = siteMeta.get(sid);
        if (!st) { st = {}; siteMeta.set(sid, st); }
        if (offsetOverride === 0 && Number.isFinite(src)) {
          const prev = srcArr.length ? srcArr[srcArr.length - 1] : src;
          pushSiteB(sid, src);
          const diff = src - prev;
          const g = Math.max(0, diff);
          const l = Math.max(0, -diff);
          if (barIdx === 0) {
            st.rsiGain = 0;
            st.rsiLoss = 0;
            pushSiteVal(sid, 50);
          } else {
            st.rsiGain = ((st.rsiGain ?? 0) * (len - 1) + g) / len;
            st.rsiLoss = ((st.rsiLoss ?? 0) * (len - 1) + l) / len;
            const rsi = st.rsiLoss <= 1e-12 ? (st.rsiGain > 0 ? 100 : 50) : 100 - 100 / (1 + st.rsiGain / st.rsiLoss);
            pushSiteVal(sid, rsi);
          }
        }
        const arr = getSiteArr(sid);
        const idx = arr.length - 1 - offsetOverride;
        return idx >= 0 ? arr[idx] : NaN;
      }
      if (op === 'tr') {
        const cH = toNum(getHistVal('high', offsetOverride));
        const cL = toNum(getHistVal('low', offsetOverride));
        const pC = toNum(getHistVal('close', offsetOverride + 1));
        if (!Number.isFinite(pC)) return cH - cL;
        return Math.max(cH - cL, Math.abs(cH - pC), Math.abs(cL - pC));
      }
      if (op === 'atr') {
        const len = Math.max(1, Math.round(toNum(evalExpr(getArg(node, 0, ['length']) || { kind: 'num', v: 14 }, 0)) || 14));
        const cH = toNum(getHistVal('high', 0));
        const cL = toNum(getHistVal('low', 0));
        const pC = toNum(getHistVal('close', 1));
        const tr = Number.isFinite(pC) ? Math.max(cH - cL, Math.abs(cH - pC), Math.abs(cL - pC)) : Math.max(cH - cL, tickSize);
        let st = siteMeta.get(sid);
        if (!st) { st = {}; siteMeta.set(sid, st); }
        if (offsetOverride === 0) {
          st.rma = st.rma === undefined ? tr : (st.rma * (len - 1) + tr) / len;
          pushSiteVal(sid, st.rma);
        }
        const arr = getSiteArr(sid);
        const idx = arr.length - 1 - offsetOverride;
        return idx >= 0 ? arr[idx] : NaN;
      }
      if (op === 'highest' || op === 'lowest') {
        const isHi = op === 'highest';
        const hasSrc = node.posArgs.length >= 2 || node.namedArgs.source !== undefined;
        const srcExpr = hasSrc
          ? getArg(node, 0, ['source'])!
          : { kind: 'id' as const, name: isHi ? 'high' : 'low' };
        const lenExpr = hasSrc ? getArg(node, 1, ['length']) : getArg(node, 0, ['length']);
        const len = Math.max(1, Math.round(toNum(evalExpr(lenExpr || { kind: 'num', v: 20 }, 0)) || 20));
        const src = toNum(evalExpr(srcExpr, 0));
        const arr = getSiteArr(sid);
        if (offsetOverride === 0) { arr.push(src); if (arr.length > 500) arr.shift(); }
        if (arr.length < len) return NaN;
        let best = arr[arr.length - len];
        for (let k = arr.length - len + 1; k < arr.length; k++) {
          best = isHi ? Math.max(best, arr[k]) : Math.min(best, arr[k]);
        }
        return best;
      }
      if (op === 'stdev') {
        const src = toNum(evalExpr(getArg(node, 0, ['source']) || { kind: 'id', name: 'close' }, 0));
        const len = Math.max(1, Math.round(toNum(evalExpr(getArg(node, 1, ['length']) || { kind: 'num', v: 20 }, 0)) || 20));
        const arr = getSiteArr(sid);
        if (offsetOverride === 0) { arr.push(src); if (arr.length > 500) arr.shift(); }
        if (arr.length < len) return NaN;
        const slice = arr.slice(-len);
        const mean = slice.reduce((s, x) => s + x, 0) / len;
        const variance = slice.reduce((s, x) => s + (x - mean) * (x - mean), 0) / len;
        return Math.sqrt(variance);
      }
      if (op === 'change' || op === 'mom') {
        const src = toNum(evalExpr(getArg(node, 0, ['source']) || { kind: 'id', name: 'close' }, 0));
        const len = Math.max(1, Math.round(toNum(evalExpr(getArg(node, 1, ['length']) || { kind: 'num', v: 1 }, 0)) || 1));
        const arr = getSiteArr(sid);
        if (offsetOverride === 0) { arr.push(src); if (arr.length > 500) arr.shift(); }
        const prevIdx = arr.length - 1 - len;
        return prevIdx >= 0 ? src - arr[prevIdx] : NaN;
      }
      if (op === 'roc') {
        const src = toNum(evalExpr(getArg(node, 0, ['source']) || { kind: 'id', name: 'close' }, 0));
        const len = Math.max(1, Math.round(toNum(evalExpr(getArg(node, 1, ['length']) || { kind: 'num', v: 1 }, 0)) || 1));
        const arr = getSiteArr(sid);
        if (offsetOverride === 0) { arr.push(src); if (arr.length > 500) arr.shift(); }
        const prevIdx = arr.length - 1 - len;
        if (prevIdx < 0 || Math.abs(arr[prevIdx]) < 1e-12) return NaN;
        return ((src - arr[prevIdx]) / arr[prevIdx]) * 100;
      }
      if (op === 'crossover' || op === 'crossunder' || op === 'cross') {
        const aNode = getArg(node, 0, ['source1']) || { kind: 'na' as const };
        const bNode = getArg(node, 1, ['source2']) || { kind: 'na' as const };
        const curA = toNum(evalExpr(aNode, offsetOverride));
        const curB = toNum(evalExpr(bNode, offsetOverride));
        const arrA = getSiteArr(sid);
        const arrB = siteHistoryB.get(sid) || [];
        const prevA = arrA.length > 0 ? arrA[arrA.length - 1] : NaN;
        const prevB = arrB.length > 0 ? arrB[arrB.length - 1] : NaN;
        if (offsetOverride === 0) {
          pushSiteVal(sid, curA);
          pushSiteB(sid, curB);
        }
        if (!Number.isFinite(curA) || !Number.isFinite(curB) || !Number.isFinite(prevA) || !Number.isFinite(prevB)) {
          return false;
        }
        const over = prevA <= prevB && curA > curB;
        const under = prevA >= prevB && curA < curB;
        if (op === 'crossover') return over;
        if (op === 'crossunder') return under;
        return over || under;
      }
      if (op === 'rising' || op === 'falling') {
        const src = toNum(evalExpr(getArg(node, 0, ['source']) || { kind: 'id', name: 'close' }, 0));
        const len = Math.max(1, Math.round(toNum(evalExpr(getArg(node, 1, ['length']) || { kind: 'num', v: 1 }, 0)) || 1));
        const arr = getSiteArr(sid);
        if (offsetOverride === 0) { arr.push(src); if (arr.length > 500) arr.shift(); }
        if (arr.length <= len) return false;
        const ref = arr[arr.length - 1 - len];
        return op === 'rising' ? src > ref : src < ref;
      }
      if (op === 'barssince') {
        const cond = toBool(evalExpr(node.posArgs[0] || { kind: 'bool', v: false }, offsetOverride));
        let st = siteMeta.get(sid);
        if (!st) { st = { barsSince: undefined }; siteMeta.set(sid, st); }
        if (offsetOverride === 0) {
          if (cond) st.barsSince = 0;
          else if (st.barsSince !== undefined) st.barsSince += 1;
        }
        return st.barsSince ?? NaN;
      }
      if (op === 'bb') {
        const src = toNum(evalExpr(getArg(node, 0, ['series']) || { kind: 'id', name: 'close' }, 0));
        const len = Math.max(1, Math.round(toNum(evalExpr(getArg(node, 1, ['length']) || { kind: 'num', v: 20 }, 0)) || 20));
        const mult = toNum(evalExpr(getArg(node, 2, ['mult']) || { kind: 'num', v: 2 }, 0)) || 2;
        const arr = getSiteArr(sid);
        if (offsetOverride === 0) { arr.push(src); if (arr.length > 500) arr.shift(); }
        if (arr.length < len) return [NaN, NaN, NaN];
        const slice = arr.slice(-len);
        const basis = slice.reduce((s, x) => s + x, 0) / len;
        const sd = Math.sqrt(slice.reduce((s, x) => s + (x - basis) * (x - basis), 0) / len);
        return [basis, basis + mult * sd, basis - mult * sd];
      }
      if (op === 'macd') {
        const src = toNum(evalExpr(getArg(node, 0, ['source']) || { kind: 'id', name: 'close' }, 0));
        const fastL = Math.max(1, Math.round(toNum(evalExpr(getArg(node, 1, ['fastlen']) || { kind: 'num', v: 12 }, 0)) || 12));
        const slowL = Math.max(1, Math.round(toNum(evalExpr(getArg(node, 2, ['slowlen']) || { kind: 'num', v: 26 }, 0)) || 26));
        const sigL = Math.max(1, Math.round(toNum(evalExpr(getArg(node, 3, ['siglen']) || { kind: 'num', v: 9 }, 0)) || 9));
        let st = siteMeta.get(sid) as { ema?: number; rma?: number; rsiGain?: number } | undefined;
        if (!st) { st = {}; siteMeta.set(sid, st); }
        if (Number.isFinite(src)) {
          st.ema = st.ema === undefined ? src : src * (2 / (fastL + 1)) + st.ema * (1 - 2 / (fastL + 1));
          st.rma = st.rma === undefined ? src : src * (2 / (slowL + 1)) + st.rma * (1 - 2 / (slowL + 1));
          const macdLine = st.ema - st.rma;
          st.rsiGain = st.rsiGain === undefined ? macdLine : macdLine * (2 / (sigL + 1)) + st.rsiGain * (1 - 2 / (sigL + 1));
          return [macdLine, st.rsiGain, macdLine - st.rsiGain];
        }
        return [NaN, NaN, NaN];
      }
    }

    // Strategy execution calls
    if (fn === 'strategy.risk.max_intraday_loss') {
      const val = toNum(evalExpr(getArg(node, 0, ['value']) || { kind: 'num', v: 0 }, 0));
      const typ = String(evalExpr(getArg(node, 1, ['type']) || { kind: 'str', v: 'cash' }, 0)).toLowerCase();
      if (val > 0) {
        if (typ === 'percent_of_equity') riskMaxIntradayLossPct = val;
        else riskMaxIntradayLossDollars = val;
      }
      return null;
    }
    if (fn === 'strategy.risk.max_position_size') {
      const val = toNum(evalExpr(getArg(node, 0, ['contracts']) || { kind: 'num', v: 0 }, 0));
      if (val > 0) riskMaxPosSize = val;
      return null;
    }
    if (fn === 'strategy.risk.max_intraday_filled_orders') {
      const val = toNum(evalExpr(getArg(node, 0, ['count']) || { kind: 'num', v: 0 }, 0));
      if (val > 0) riskMaxFilledOrders = Math.round(val);
      return null;
    }
    if (fn === 'strategy.risk.max_cons_loss_days') {
      const val = toNum(evalExpr(getArg(node, 0, ['count']) || { kind: 'num', v: 0 }, 0));
      if (val > 0) riskMaxConsLossDays = Math.round(val);
      return null;
    }

    if (fn === 'strategy.entry') {
      const whenArg = node.namedArgs.when;
      if (whenArg !== undefined && !toBool(evalExpr(whenArg, 0))) return null;
      if (!isRiskAllowed()) return null;

      const entryId = String(evalExpr(getArg(node, 0, ['id']) || { kind: 'str', v: 'Entry' }, 0));
      const dirRaw = String(evalExpr(getArg(node, 1, ['direction']) || { kind: 'str', v: 'LONG' }, 0)).toUpperCase();
      const targetSide: 'LONG' | 'SHORT' = dirRaw.includes('SHORT') ? 'SHORT' : 'LONG';
      const qtyArg = getArg(node, 2, ['qty']);
      const explicitQty = qtyArg ? toNum(evalExpr(qtyArg, 0)) : undefined;

      const curCandle = candles[barIdx];
      // Reversal if opposite side open
      if (openPos && openPos.side !== targetSide) {
        closePosition(curCandle.c, curCandle.t, 'SIGNAL', barSnapshot);
      }
      if (!openPos) {
        const fillPx = targetSide === 'LONG' ? curCandle.c + slippagePts : curCandle.c - slippagePts;
        const qty = computeQty(fillPx, explicitQty);
        const tradeId = `tr_${trades.length + 1}`;
        const gk = greeksLookup ? greeksLookup(curCandle.t) : null;
        openPos = {
          tradeId,
          entryId,
          side: targetSide,
          qty,
          entryTime: curCandle.t,
          entryPrice: fillPx,
          maePoints: 0,
          mfePoints: 0,
          entryContext: { ...barSnapshot, firedRules: [entryId] },
          netGex: gk?.net_gex ?? null,
          netDex: gk?.net_dex ?? null,
          delta: gk?.atm_delta ?? 0.5,
        };
        dayFilledOrders += 1;
        markers.push({
          time: curCandle.t,
          price: fillPx,
          side: targetSide === 'LONG' ? 'BUY' : 'SELL',
          label: targetSide === 'LONG' ? 'B' : 'S',
          tradeId,
        });
      }
      return null;
    }

    if (fn === 'strategy.close') {
      const whenArg = node.namedArgs.when;
      if (whenArg !== undefined && !toBool(evalExpr(whenArg, 0))) return null;
      const targetId = String(evalExpr(getArg(node, 0, ['id']) || { kind: 'str', v: '' }, 0));
      if (openPos && (!targetId || openPos.entryId.toLowerCase() === targetId.toLowerCase())) {
        closePosition(candles[barIdx].c, candles[barIdx].t, 'SIGNAL', barSnapshot);
      }
      return null;
    }

    if (fn === 'strategy.close_all') {
      const whenArg = node.namedArgs.when;
      if (whenArg !== undefined && !toBool(evalExpr(whenArg, 0))) return null;
      if (openPos) {
        closePosition(candles[barIdx].c, candles[barIdx].t, 'SIGNAL', barSnapshot);
      }
      return null;
    }

    if (fn === 'strategy.exit') {
      const whenArg = node.namedArgs.when;
      if (whenArg !== undefined && !toBool(evalExpr(whenArg, 0))) return null;
      const id = String(evalExpr(getArg(node, 0, ['id']) || { kind: 'str', v: 'Exit' }, 0));
      const fromEntry = getArg(node, 1, ['from_entry'])
        ? String(evalExpr(getArg(node, 1, ['from_entry'])!, 0))
        : '';
      const stopRaw = node.namedArgs.stop ? toNum(evalExpr(node.namedArgs.stop, 0)) : NaN;
      const limitRaw = node.namedArgs.limit ? toNum(evalExpr(node.namedArgs.limit, 0)) : NaN;
      const profitRaw = node.namedArgs.profit ? toNum(evalExpr(node.namedArgs.profit, 0)) : NaN;
      const lossRaw = node.namedArgs.loss ? toNum(evalExpr(node.namedArgs.loss, 0)) : NaN;
      const trailPtsRaw = node.namedArgs.trail_points ? toNum(evalExpr(node.namedArgs.trail_points, 0)) : NaN;
      const trailOffRaw = node.namedArgs.trail_offset ? toNum(evalExpr(node.namedArgs.trail_offset, 0)) : NaN;

      const spec: OpenExitSpec = {
        id,
        fromEntry,
        stopPrice: Number.isFinite(stopRaw) ? stopRaw : null,
        limitPrice: Number.isFinite(limitRaw) ? limitRaw : null,
        profitTicks: Number.isFinite(profitRaw) && profitRaw > 0 ? profitRaw : null,
        lossTicks: Number.isFinite(lossRaw) && lossRaw > 0 ? lossRaw : null,
        trailPoints: Number.isFinite(trailPtsRaw) && trailPtsRaw > 0 ? trailPtsRaw : null,
        trailOffsetTicks: Number.isFinite(trailOffRaw) && trailOffRaw > 0 ? trailOffRaw : null,
        trailActivated: false,
        trailHighWater: null,
      };
      const existingIdx = exitSpecs.findIndex((s) => s.id === id);
      if (existingIdx >= 0) exitSpecs[existingIdx] = spec;
      else exitSpecs.push(spec);
      return null;
    }

    // No-op display/UI calls
    return null;
  };

  const execStmt = (stmt: StmtNode) => {
    switch (stmt.kind) {
      case 'expr':
        evalExpr(stmt.expr, 0);
        break;
      case 'assign': {
        if (stmt.isVar) varDeclaredPersistent.add(stmt.target);
        if (stmt.isVar && varDeclaredPersistent.has(stmt.target) && varCurrent.has(stmt.target) && !stmt.isReassign) {
          break;
        }
        const v = evalExpr(stmt.expr, 0);
        varCurrent.set(stmt.target, v);
        // Track numeric indicator variables for optional overlay metadata
        if (typeof v === 'number' && Number.isFinite(v) && stmt.expr.kind === 'call' && stmt.expr.name.startsWith('ta.')) {
          if (!trackedOverlays.has(stmt.target) && trackedOverlays.size < 6) {
            trackedOverlays.set(stmt.target, {
              id: `pine_${stmt.target}`,
              label: stmt.target,
              color: overlayColors[overlayColorIdx++ % overlayColors.length],
              pane: stmt.expr.name === 'ta.rsi' || stmt.expr.name === 'ta.atr' ? 'sub' : 'overlay',
              points: [],
            });
          }
          const s = trackedOverlays.get(stmt.target);
          if (s) s.points.push({ t: candles[barIdx].t, v });
        }
        break;
      }
      case 'tupleAssign': {
        const res = evalExpr(stmt.expr, 0);
        if (Array.isArray(res)) {
          stmt.targets.forEach((t, i) => varCurrent.set(t, res[i] ?? null));
        }
        break;
      }
      case 'if': {
        for (const br of stmt.branches) {
          if (br.cond === null || toBool(evalExpr(br.cond, 0))) {
            for (const sub of br.body) execStmt(sub);
            break;
          }
        }
        break;
      }
    }
  };

  // Main bar-by-bar loop
  for (let i = 0; i < candles.length; i++) {
    barIdx = i;
    const c = candles[i];
    const dayKey = getFuturesSessionDayKey(c.t);

    if (dayKey !== riskCurDay) {
      if (riskCurDay) {
        if (dayRealizedPnl < 0) {
          consLossDays += 1;
          if (riskMaxConsLossDays !== null && consLossDays >= riskMaxConsLossDays) {
            runHalted = true;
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

    if (dayKey !== curSessDay) {
      curSessDay = dayKey;
      cumV = 0;
      cumPV = 0;
    }
    const typPx = (c.h + c.l + c.c) / 3;
    const barVol = Math.max(c.v, 1);
    cumV += barVol;
    cumPV += typPx * barVol;
    const vwap = cumV > 0 ? cumPV / cumV : c.c;

    const barDelta = Number.isFinite(c.delta) ? c.delta : c.levels.reduce((s, lv) => s + lv.askVol - lv.bidVol, 0);
    cvd += barDelta;
    const gk = greeksLookup ? greeksLookup(c.t) : null;

    // Push built-in series histories BEFORE evaluating statements
    const hl2 = (c.h + c.l) / 2;
    const hlc3 = typPx;
    const ohlc4 = (c.o + c.h + c.l + c.c) / 4;
    const hlcc4 = (c.h + c.l + c.c + c.c) / 4;
    const pushBuiltin = (k: string, v: number) => {
      const a = builtinSeriesHist[k];
      a.push(v);
      if (a.length > 500) a.shift();
    };
    pushBuiltin('open', c.o);
    pushBuiltin('high', c.h);
    pushBuiltin('low', c.l);
    pushBuiltin('close', c.c);
    pushBuiltin('volume', c.v);
    pushBuiltin('hl2', hl2);
    pushBuiltin('hlc3', hlc3);
    pushBuiltin('ohlc4', ohlc4);
    pushBuiltin('hlcc4', hlcc4);
    pushBuiltin('vwap', vwap);
    pushBuiltin('delta', barDelta);
    pushBuiltin('cvd', cvd);

    const et = getZoneParts(c.t, 'ET');
    const isRth = et.minutesFromMidnight >= 9 * 60 + 30 && et.minutesFromMidnight < 16 * 60;

    curBuiltins = {
      open: c.o,
      high: c.h,
      low: c.l,
      close: c.c,
      volume: c.v,
      vol: c.v,
      hl2,
      hlc3,
      ohlc4,
      hlcc4,
      vwap,
      delta: barDelta,
      bar_delta: barDelta,
      cvd,
      'session.ismarket': isRth,
      'session.isfirstbar': i === 0,
      net_gex: gk?.net_gex ?? 0,
      gex: gk?.net_gex ?? 0,
      net_dex: gk?.net_dex ?? 0,
      dex: gk?.net_dex ?? 0,
      net_vanna: gk?.net_vanna ?? 0,
      net_charm: gk?.net_charm ?? 0,
      net_vega: gk?.net_vega ?? 0,
      net_theta: gk?.net_theta ?? 0,
      atm_delta: gk?.atm_delta ?? 0.5,
      iv_pct: gk?.iv_pct ?? 18,
      vix: gk?.vix ?? 18,
      call_wall: gk?.call_wall_nq ?? c.c * 1.02,
      put_wall: gk?.put_wall_nq ?? c.c * 0.98,
      gamma_flip: gk?.gamma_flip_nq ?? c.c * 0.995,
      positive_gex: (gk?.net_gex ?? 0) > 0,
      negative_gex: (gk?.net_gex ?? 0) < 0,
      above_flip: c.c > (gk?.gamma_flip_nq ?? c.c),
      below_flip: c.c < (gk?.gamma_flip_nq ?? c.c),
      time: c.t,
    };

    barSnapshot = {
      vwap: Number(vwap.toFixed(2)),
      delta: Math.round(barDelta),
      cvd: Math.round(cvd),
      callWall: gk?.call_wall_nq ?? null,
      putWall: gk?.put_wall_nq ?? null,
      gammaFlip: gk?.gamma_flip_nq ?? null,
    };

    // 1) Evaluate resting strategy.exit orders intra-bar against high/low BEFORE running signals
    const activePos = openPos as OpenPosition | null;
    if (activePos && exitSpecs.length > 0) {
      const barFav = activePos.side === 'LONG' ? Math.max(0, c.h - activePos.entryPrice) : Math.max(0, activePos.entryPrice - c.l);
      const barAdv = activePos.side === 'LONG' ? Math.max(0, activePos.entryPrice - c.l) : Math.max(0, c.h - activePos.entryPrice);
      activePos.mfePoints = Math.max(activePos.mfePoints, barFav);
      activePos.maePoints = Math.max(activePos.maePoints, barAdv);

      for (const spec of exitSpecs) {
        if (spec.fromEntry && spec.fromEntry.toLowerCase() !== activePos.entryId.toLowerCase()) continue;
        let stopPx: number | null = spec.stopPrice;
        let limitPx: number | null = spec.limitPrice;
        if (spec.lossTicks !== null) {
          const cand = activePos.side === 'LONG'
            ? activePos.entryPrice - spec.lossTicks * tickSize
            : activePos.entryPrice + spec.lossTicks * tickSize;
          if (stopPx === null || (activePos.side === 'LONG' ? cand > stopPx : cand < stopPx)) stopPx = cand;
        }
        if (spec.profitTicks !== null) {
          const cand = activePos.side === 'LONG'
            ? activePos.entryPrice + spec.profitTicks * tickSize
            : activePos.entryPrice - spec.profitTicks * tickSize;
          if (limitPx === null || (activePos.side === 'LONG' ? cand < limitPx : cand > limitPx)) limitPx = cand;
        }
        // Trailing stop logic (trail_points / trail_offset in ticks)
        if (spec.trailPoints !== null && spec.trailOffsetTicks !== null) {
          const trigDist = spec.trailPoints * tickSize;
          const offDist = spec.trailOffsetTicks * tickSize;
          if (!spec.trailActivated && barFav >= trigDist) {
            spec.trailActivated = true;
            spec.trailHighWater = activePos.side === 'LONG' ? c.h : c.l;
          }
          if (spec.trailActivated) {
            if (activePos.side === 'LONG') {
              spec.trailHighWater = Math.max(spec.trailHighWater ?? c.h, c.h);
              const tStop = spec.trailHighWater - offDist;
              if (stopPx === null || tStop > stopPx) stopPx = tStop;
            } else {
              spec.trailHighWater = Math.min(spec.trailHighWater ?? c.l, c.l);
              const tStop = spec.trailHighWater + offDist;
              if (stopPx === null || tStop < stopPx) stopPx = tStop;
            }
          }
        }
        const hitStop = stopPx !== null && (activePos.side === 'LONG' ? c.l <= stopPx : c.h >= stopPx);
        const hitLimit = limitPx !== null && (activePos.side === 'LONG' ? c.h >= limitPx : c.l <= limitPx);
        if (hitStop && hitLimit) {
          // Conservative fill: stop hits first on dual-touch bars
          closePosition(stopPx!, c.t, 'SL', barSnapshot);
          break;
        } else if (hitStop) {
          closePosition(stopPx!, c.t, spec.trailActivated ? 'TRAIL' : 'SL', barSnapshot);
          break;
        } else if (hitLimit) {
          closePosition(limitPx!, c.t, 'TP', barSnapshot);
          break;
        }
      }
    } else if (activePos) {
      const barFav = activePos.side === 'LONG' ? Math.max(0, c.h - activePos.entryPrice) : Math.max(0, activePos.entryPrice - c.l);
      const barAdv = activePos.side === 'LONG' ? Math.max(0, activePos.entryPrice - c.l) : Math.max(0, c.h - activePos.entryPrice);
      activePos.mfePoints = Math.max(activePos.mfePoints, barFav);
      activePos.maePoints = Math.max(activePos.maePoints, barAdv);
    }

    // 2) Execute script AST for this bar
    for (const stmt of ast) execStmt(stmt);

    // 3) Commit variable histories for `[offset]` lookups on subsequent bars
    for (const [k, v] of varCurrent.entries()) {
      let arr = varHistory.get(k);
      if (!arr) { arr = []; varHistory.set(k, arr); }
      arr.push(v);
      if (arr.length > 500) arr.shift();
    }
  }

  // Close open position on final bar of selected date range
  if (openPos) {
    const last = candles[candles.length - 1];
    closePosition(last.c, last.t, 'EOD', barSnapshot);
  }

  return {
    meta,
    trades,
    markers,
    indicatorSeries: [...trackedOverlays.values()].filter((s) => s.points.length > 0),
  };
}
