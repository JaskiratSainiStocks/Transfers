import { useEffect, useMemo, useState } from 'react';
import { Calendar, ChevronLeft, ChevronRight, Download, FileJson, StickyNote, X } from 'lucide-react';
import type { ChartTimezone } from '../lib/quantMath';
import { formatZoneStamp, getTimezoneSuffix, getZoneParts } from './chart/chartTimeAndSession';

const DAILY_JOURNAL_STORAGE_KEY = 'deepgex_daily_journal_notes_v1';

export interface AnalyticsTradeItem {
  id: string;
  symbol: string;
  side: 'LONG' | 'SHORT';
  qty: number;
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  pnlDollars: number;
  pnlPoints?: number;
  commission?: number;
  reason?: string;
  setupTag?: string;
  note?: string;
  riskDollars?: number;
}

export interface TradeAnalyticsPanelProps {
  trades: AnalyticsTradeItem[];
  title?: string;
  timezone?: ChartTimezone;
  exportFilenamePrefix?: string;
}

const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH_FULL_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

function fmtSignedDollars(v: number): string {
  const abs = Math.abs(v);
  const sign = v > 0 ? '+' : v < 0 ? '-' : '';
  if (abs >= 1000) {
    return `${sign}$${abs.toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
  }
  return `${sign}$${abs.toFixed(0)}`;
}

function escapeCsvCell(val: unknown): string {
  const str = String(val ?? '');
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function triggerFileDownload(content: string, mimeType: string, filename: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function loadDailyNotes(): Record<string, string> {
  try {
    const raw = localStorage.getItem(DAILY_JOURNAL_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') return parsed as Record<string, string>;
    }
  } catch {
    // ignore storage errors
  }
  return {};
}

export function TradeAnalyticsPanel({
  trades,
  title = 'Trade Journal Analytics & Export',
  timezone = 'ET',
  exportFilenamePrefix = 'trades_export',
}: TradeAnalyticsPanelProps) {
  const initialMonth = useMemo(() => {
    if (trades.length > 0) {
      const latestTs = trades.reduce((mx, t) => Math.max(mx, t.exitTime || t.entryTime), 0);
      const p = getZoneParts(latestTs || Date.now(), timezone);
      return { year: p.year, monthIdx: p.monthIdx };
    }
    const p = getZoneParts(Date.now(), timezone);
    return { year: p.year, monthIdx: p.monthIdx };
  }, [trades, timezone]);

  const [monthCursor, setMonthCursor] = useState<{ year: number; monthIdx: number }>(initialMonth);
  const [selectedDayKey, setSelectedDayKey] = useState<string | null>(null);
  const [dailyNotes, setDailyNotes] = useState<Record<string, string>>(() => loadDailyNotes());

  useEffect(() => {
    try {
      localStorage.setItem(DAILY_JOURNAL_STORAGE_KEY, JSON.stringify(dailyNotes));
    } catch {
      // ignore storage errors
    }
  }, [dailyNotes]);

  const shiftMonth = (delta: number) => {
    setMonthCursor((prev) => {
      const d = new Date(Date.UTC(prev.year, prev.monthIdx + delta, 1));
      return { year: d.getUTCFullYear(), monthIdx: d.getUTCMonth() };
    });
  };

  // Daily PnL map + trades list keyed by YYYY-MM-DD in selected timezone (#101)
  const dailyMap = useMemo(() => {
    const map = new Map<string, { pnl: number; count: number; wins: number; trades: AnalyticsTradeItem[] }>();
    for (const t of trades) {
      const p = getZoneParts(t.exitTime || t.entryTime, timezone);
      const key = `${p.year}-${String(p.monthIdx + 1).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
      const cur = map.get(key) || { pnl: 0, count: 0, wins: 0, trades: [] };
      cur.pnl += t.pnlDollars;
      cur.count += 1;
      if (t.pnlDollars > 0) cur.wins += 1;
      cur.trades.push(t);
      map.set(key, cur);
    }
    return map;
  }, [trades, timezone]);

  // Calendar grid for current monthCursor
  const calendarDays = useMemo(() => {
    const firstWeekday = new Date(Date.UTC(monthCursor.year, monthCursor.monthIdx, 1)).getUTCDay();
    const daysInMonth = new Date(Date.UTC(monthCursor.year, monthCursor.monthIdx + 1, 0)).getUTCDate();
    const cells: Array<{
      day: number | null;
      dateKey: string;
      pnl: number;
      count: number;
      wins: number;
    }> = [];
    for (let i = 0; i < firstWeekday; i++) {
      cells.push({ day: null, dateKey: `pad-start-${i}`, pnl: 0, count: 0, wins: 0 });
    }
    for (let d = 1; d <= daysInMonth; d++) {
      const dateKey = `${monthCursor.year}-${String(monthCursor.monthIdx + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const stats = dailyMap.get(dateKey);
      cells.push({
        day: d,
        dateKey,
        pnl: stats?.pnl ?? 0,
        count: stats?.count ?? 0,
        wins: stats?.wins ?? 0,
      });
    }
    return cells;
  }, [monthCursor, dailyMap]);

  const monthStats = useMemo(() => {
    let net = 0;
    let count = 0;
    let greenDays = 0;
    let redDays = 0;
    let maxAbsDay = 1;
    for (const cell of calendarDays) {
      if (cell.day === null || cell.count === 0) continue;
      net += cell.pnl;
      count += cell.count;
      if (cell.pnl > 0) greenDays += 1;
      else if (cell.pnl < 0) redDays += 1;
      maxAbsDay = Math.max(maxAbsDay, Math.abs(cell.pnl));
    }
    return { net, count, greenDays, redDays, maxAbsDay };
  }, [calendarDays]);

  // #99 R-Multiple Distribution Histogram & Expectancy Tracker
  const rAnalytics = useMemo(() => {
    const lossAbs = trades
      .filter((t) => t.pnlDollars < 0)
      .map((t) => Math.abs(t.pnlDollars))
      .sort((a, b) => a - b);
    const inferredUnitRisk =
      lossAbs.length > 0
        ? lossAbs[Math.floor(lossAbs.length * 0.5)]
        : Math.max(100, ...trades.map((t) => Math.abs(t.pnlDollars) * 0.5));

    const rValues: number[] = [];
    const rMap = new Map<string, number>();
    let winRTotal = 0;
    let winCount = 0;
    let lossRTotal = 0;
    let lossCount = 0;

    for (const t of trades) {
      const baseRisk = t.riskDollars && t.riskDollars > 0 ? t.riskDollars : inferredUnitRisk;
      const r = baseRisk > 0 ? t.pnlDollars / baseRisk : 0;
      rValues.push(r);
      rMap.set(t.id, r);
      if (t.pnlDollars > 0) {
        winRTotal += r;
        winCount += 1;
      } else if (t.pnlDollars < 0) {
        lossRTotal += Math.abs(r);
        lossCount += 1;
      }
    }

    const total = Math.max(trades.length, 1);
    const winProb = winCount / total;
    const lossProb = lossCount / total;
    const avgWinR = winCount > 0 ? winRTotal / winCount : 0;
    const avgLossR = lossCount > 0 ? lossRTotal / lossCount : 0;
    const expectancyR = winProb * avgWinR - lossProb * avgLossR;

    const bucketDefs = [
      { label: '<-2R', min: -999, max: -2, positive: false },
      { label: '-2..-1R', min: -2, max: -1, positive: false },
      { label: '-1..0R', min: -1, max: 0, positive: false },
      { label: '0..1R', min: 0, max: 1, positive: true },
      { label: '1..2R', min: 1, max: 2, positive: true },
      { label: '2..3R', min: 2, max: 3, positive: true },
      { label: '3..5R', min: 3, max: 5, positive: true },
      { label: '>5R', min: 5, max: 999, positive: true },
    ];
    const buckets = bucketDefs.map((bd) => ({
      ...bd,
      count: rValues.filter((r) => r >= bd.min && r < bd.max).length,
    }));
    const maxBucketCount = Math.max(1, ...buckets.map((b) => b.count));

    return {
      inferredUnitRisk,
      rMap,
      avgWinR,
      avgLossR,
      expectancyR,
      winRatePct: winProb * 100,
      buckets,
      maxBucketCount,
    };
  }, [trades]);

  // Hour-of-Day breakdown in selected timezone (based on entryTime)
  const hourlyStats = useMemo(() => {
    const buckets = Array.from({ length: 24 }, (_, hour) => ({
      hour,
      count: 0,
      wins: 0,
      pnl: 0,
    }));
    for (const t of trades) {
      const p = getZoneParts(t.entryTime || t.exitTime, timezone);
      const b = buckets[p.hour];
      if (!b) continue;
      b.count += 1;
      b.pnl += t.pnlDollars;
      if (t.pnlDollars > 0) b.wins += 1;
    }
    return buckets.filter((b) => b.count > 0);
  }, [trades, timezone]);

  // Day-of-Week breakdown
  const weekdayStats = useMemo(() => {
    const buckets = Array.from({ length: 7 }, (_, wd) => ({
      wd,
      label: WEEKDAY_LABELS[wd],
      count: 0,
      wins: 0,
      pnl: 0,
    }));
    for (const t of trades) {
      const p = getZoneParts(t.entryTime || t.exitTime, timezone);
      const b = buckets[p.weekday];
      if (!b) continue;
      b.count += 1;
      b.pnl += t.pnlDollars;
      if (t.pnlDollars > 0) b.wins += 1;
    }
    return buckets;
  }, [trades, timezone]);

  // Setup Tag attribution
  const setupStats = useMemo(() => {
    const map = new Map<string, { tag: string; count: number; wins: number; pnl: number }>();
    for (const t of trades) {
      const rawTag = (t.setupTag || '').trim();
      if (!rawTag) continue;
      const cur = map.get(rawTag) || { tag: rawTag, count: 0, wins: 0, pnl: 0 };
      cur.count += 1;
      cur.pnl += t.pnlDollars;
      if (t.pnlDollars > 0) cur.wins += 1;
      map.set(rawTag, cur);
    }
    return Array.from(map.values()).sort((a, b) => b.pnl - a.pnl);
  }, [trades]);

  const maxAbsHourPnl = useMemo(
    () => Math.max(1, ...hourlyStats.map((h) => Math.abs(h.pnl))),
    [hourlyStats],
  );

  const selectedDayRecord = selectedDayKey ? dailyMap.get(selectedDayKey) : undefined;

  const handleExportCsv = () => {
    const tzLabel = getTimezoneSuffix(timezone);
    const headers = [
      'ID',
      'Symbol',
      'Side',
      'Qty',
      `Entry Time (${tzLabel})`,
      `Exit Time (${tzLabel})`,
      'Entry Price',
      'Exit Price',
      'PnL Points',
      'PnL Dollars',
      'R-Multiple',
      'Commission',
      'Reason',
      'Setup Tag',
      'Note',
    ];
    const rows = trades.map((t) => [
      t.id,
      t.symbol,
      t.side,
      t.qty,
      formatZoneStamp(t.entryTime, timezone),
      formatZoneStamp(t.exitTime, timezone),
      t.entryPrice,
      t.exitPrice,
      t.pnlPoints ?? '',
      t.pnlDollars.toFixed(2),
      (rAnalytics.rMap.get(t.id) ?? 0).toFixed(2),
      t.commission !== undefined ? t.commission.toFixed(2) : '',
      t.reason ?? '',
      t.setupTag ?? '',
      t.note ?? '',
    ]);
    const csv = [headers.map(escapeCsvCell).join(','), ...rows.map((r) => r.map(escapeCsvCell).join(','))].join('\n');
    const stamp = new Date().toISOString().slice(0, 10);
    triggerFileDownload(csv, 'text/csv;charset=utf-8;', `${exportFilenamePrefix}_${stamp}.csv`);
  };

  const handleExportJson = () => {
    const stamp = new Date().toISOString().slice(0, 10);
    const payload = {
      exportedAtIso: new Date().toISOString(),
      timezone,
      totalTrades: trades.length,
      expectancyR: Number(rAnalytics.expectancyR.toFixed(3)),
      dailyNotes,
      trades,
    };
    triggerFileDownload(
      JSON.stringify(payload, null, 2),
      'application/json;charset=utf-8;',
      `${exportFilenamePrefix}_${stamp}.json`,
    );
  };

  return (
    <section className="dc-panel p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--dc-border)] pb-2.5">
        <div className="flex items-center gap-2">
          <Calendar className="w-4 h-4 text-sky-400" />
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">{title}</h3>
          <span className="text-[11px] font-mono text-slate-500">
            {trades.length} closed trades · {getTimezoneSuffix(timezone)}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={handleExportCsv}
            disabled={trades.length === 0}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border border-emerald-500/40 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-300 text-[11px] font-mono disabled:opacity-40"
          >
            <Download className="w-3 h-3" />
            <span>Export CSV</span>
          </button>
          <button
            type="button"
            onClick={handleExportJson}
            disabled={trades.length === 0}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border border-sky-500/40 bg-sky-500/10 hover:bg-sky-500/20 text-sky-300 text-[11px] font-mono disabled:opacity-40"
          >
            <FileJson className="w-3 h-3" />
            <span>Export JSON</span>
          </button>
        </div>
      </div>

      {trades.length === 0 ? (
        <div className="py-8 text-center text-xs text-slate-500">
          No closed trades yet. Execute or run a backtest to populate the monthly P&amp;L calendar, R-multiple distribution, and session breakdown.
        </div>
      ) : (
        <div className="space-y-4">
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
            {/* Monthly P&L Calendar Heatmap (Click any day for #101 Drilldown) */}
            <div className="xl:col-span-6 dc-subpanel p-3 rounded space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => shiftMonth(-1)}
                    className="p-1 rounded border border-[var(--dc-border)] text-slate-400 hover:text-slate-100"
                    aria-label="Previous month"
                  >
                    <ChevronLeft className="w-3.5 h-3.5" />
                  </button>
                  <span className="text-xs font-semibold font-mono text-slate-800 dark:text-slate-100 min-w-[125px] text-center">
                    {MONTH_FULL_NAMES[monthCursor.monthIdx]} {monthCursor.year}
                  </span>
                  <button
                    type="button"
                    onClick={() => shiftMonth(1)}
                    className="p-1 rounded border border-[var(--dc-border)] text-slate-400 hover:text-slate-100"
                    aria-label="Next month"
                  >
                    <ChevronRight className="w-3.5 h-3.5" />
                  </button>
                </div>
                <div className="flex items-center gap-2 text-[11px] font-mono tabular-nums">
                  <span className={monthStats.net >= 0 ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                    {fmtSignedDollars(monthStats.net)}
                  </span>
                  <span className="text-slate-500">
                    {monthStats.greenDays}G / {monthStats.redDays}R · {monthStats.count}tr
                  </span>
                </div>
              </div>

              <div className="grid grid-cols-7 gap-1 text-[10px] font-mono text-slate-500 text-center">
                {WEEKDAY_LABELS.map((wd) => (
                  <div key={wd} className="py-0.5">
                    {wd}
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-7 gap-1">
                {calendarDays.map((cell) => {
                  if (cell.day === null) {
                    return <div key={cell.dateKey} className="h-12 rounded bg-transparent" />;
                  }
                  const hasTrades = cell.count > 0;
                  const hasNote = Boolean(dailyNotes[cell.dateKey]?.trim());
                  const isSelected = selectedDayKey === cell.dateKey;
                  const intensity = hasTrades ? Math.min(0.42, 0.12 + (Math.abs(cell.pnl) / monthStats.maxAbsDay) * 0.3) : 0;
                  const bgStyle = !hasTrades
                    ? undefined
                    : cell.pnl > 0
                      ? { backgroundColor: `rgba(16, 185, 129, ${intensity.toFixed(2)})` }
                      : cell.pnl < 0
                        ? { backgroundColor: `rgba(244, 63, 94, ${intensity.toFixed(2)})` }
                        : { backgroundColor: 'rgba(148, 163, 184, 0.14)' };
                  return (
                    <button
                      type="button"
                      key={cell.dateKey}
                      onClick={() => setSelectedDayKey((prev) => (prev === cell.dateKey ? null : cell.dateKey))}
                      style={bgStyle}
                      title={
                        hasTrades
                          ? `${cell.dateKey}: ${fmtSignedDollars(cell.pnl)} (${cell.wins}/${cell.count} wins) — Click to inspect`
                          : `${cell.dateKey}: Click to add daily note`
                      }
                      className={`h-12 rounded border px-1 py-0.5 flex flex-col justify-between text-left font-mono tabular-nums transition-all cursor-pointer ${
                        isSelected
                          ? 'ring-2 ring-sky-400 border-sky-400'
                          : hasTrades
                            ? cell.pnl >= 0
                              ? 'border-emerald-500/35 hover:border-emerald-400'
                              : 'border-rose-500/35 hover:border-rose-400'
                            : 'border-[var(--dc-border)] bg-slate-900/20 hover:border-slate-600'
                      }`}
                    >
                      <div className="flex items-center justify-between text-[9px] text-slate-400 w-full">
                        <span className="flex items-center gap-0.5">
                          <span>{cell.day}</span>
                          {hasNote && <span className="w-1.5 h-1.5 rounded-full bg-amber-400 inline-block" />}
                        </span>
                        {hasTrades && <span>{cell.count}t</span>}
                      </div>
                      {hasTrades && (
                        <div
                          className={`text-[10px] font-semibold leading-tight truncate w-full ${
                            cell.pnl >= 0 ? 'text-emerald-300' : 'text-rose-300'
                          }`}
                        >
                          {fmtSignedDollars(cell.pnl)}
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>
              <div className="text-[10px] text-slate-500 font-mono">
                Click any day cell to inspect individual executions and write persistent daily journal notes.
              </div>
            </div>

            {/* Right Column: #99 R-Multiple Distribution + Hour/Day Breakdown */}
            <div className="xl:col-span-6 space-y-3">
              {/* #99 R-Multiple Distribution Histogram & Expectancy Tracker */}
              <div className="dc-subpanel p-3 rounded space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-slate-700 dark:text-slate-200">
                    R-Multiple Distribution &amp; Expectancy Tracker
                  </span>
                  <div className="flex items-center gap-3 text-[11px] font-mono tabular-nums">
                    <span className={rAnalytics.expectancyR >= 0 ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                      Exp: {rAnalytics.expectancyR >= 0 ? '+' : ''}{rAnalytics.expectancyR.toFixed(2)}R
                    </span>
                    <span className="text-slate-400">
                      AvgW +{rAnalytics.avgWinR.toFixed(2)}R / AvgL -{rAnalytics.avgLossR.toFixed(2)}R
                    </span>
                    <span className="text-slate-500" title="1R baseline risk used">
                      1R=${Math.round(rAnalytics.inferredUnitRisk)}
                    </span>
                  </div>
                </div>
                <div className="grid grid-cols-8 gap-1.5 items-end h-20 pt-2">
                  {rAnalytics.buckets.map((b) => {
                    const barH = b.count > 0 ? Math.max(12, Math.round((b.count / rAnalytics.maxBucketCount) * 100)) : 4;
                    return (
                      <div key={b.label} className="flex flex-col items-center justify-end h-full gap-1 font-mono">
                        <span className="text-[9px] text-slate-400 tabular-nums">{b.count || ''}</span>
                        <div className="w-full flex-1 flex items-end">
                          <div
                            className={`w-full rounded-t transition-all ${
                              b.count === 0
                                ? 'bg-slate-800/50'
                                : b.positive
                                  ? 'bg-emerald-500/75'
                                  : 'bg-rose-500/75'
                            }`}
                            style={{ height: `${barH}%` }}
                            title={`${b.label}: ${b.count} trades`}
                          />
                        </div>
                        <span className="text-[9px] text-slate-500 truncate max-w-full">{b.label}</span>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="dc-subpanel p-3 rounded space-y-2">
                <div className="flex items-center justify-between text-[11px] font-semibold text-slate-700 dark:text-slate-200">
                  <span>Hour of Day Win Rate &amp; Net PnL ({getTimezoneSuffix(timezone)})</span>
                  <span className="font-mono text-[10px] text-slate-500">By Entry Hour</span>
                </div>
                <div className="space-y-1 max-h-36 overflow-y-auto pr-1">
                  {hourlyStats.map((h) => {
                    const wr = h.count > 0 ? Math.round((h.wins / h.count) * 100) : 0;
                    const widthPct = Math.max(4, Math.round((Math.abs(h.pnl) / maxAbsHourPnl) * 100));
                    return (
                      <div key={h.hour} className="grid grid-cols-12 items-center gap-2 text-[11px] font-mono tabular-nums">
                        <span className="col-span-2 text-slate-400">
                          {String(h.hour).padStart(2, '0')}:00
                        </span>
                        <div className="col-span-5 h-2.5 rounded bg-slate-800/70 overflow-hidden">
                          <div
                            className={`h-full rounded ${h.pnl >= 0 ? 'bg-emerald-500/80' : 'bg-rose-500/80'}`}
                            style={{ width: `${widthPct}%` }}
                          />
                        </div>
                        <span className="col-span-2 text-right text-slate-400">
                          {wr}% ({h.count})
                        </span>
                        <span className={`col-span-3 text-right font-semibold ${h.pnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                          {fmtSignedDollars(h.pnl)}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="dc-subpanel p-3 rounded space-y-2">
                <div className="text-[11px] font-semibold text-slate-700 dark:text-slate-200">
                  Day of Week Performance ({getTimezoneSuffix(timezone)})
                </div>
                <div className="grid grid-cols-7 gap-1 text-center font-mono tabular-nums">
                  {weekdayStats.map((d) => {
                    const wr = d.count > 0 ? Math.round((d.wins / d.count) * 100) : 0;
                    return (
                      <div
                        key={d.wd}
                        className={`rounded border px-1 py-1.5 ${
                          d.count === 0
                            ? 'border-[var(--dc-border)] opacity-50'
                            : d.pnl >= 0
                              ? 'border-emerald-500/35 bg-emerald-500/10'
                              : 'border-rose-500/35 bg-rose-500/10'
                        }`}
                      >
                        <div className="text-[10px] text-slate-400">{d.label}</div>
                        <div className={`text-[11px] font-semibold ${d.count === 0 ? 'text-slate-500' : d.pnl >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>
                          {d.count > 0 ? fmtSignedDollars(d.pnl) : '—'}
                        </div>
                        <div className="text-[9px] text-slate-500">
                          {d.count > 0 ? `${wr}% · ${d.count}t` : '0t'}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {setupStats.length > 0 && (
                <div className="dc-subpanel p-3 rounded space-y-1.5">
                  <div className="text-[11px] font-semibold text-slate-700 dark:text-slate-200">
                    Setup Tag Attribution
                  </div>
                  <div className="flex flex-wrap gap-1.5 font-mono text-[11px] tabular-nums">
                    {setupStats.map((s) => {
                      const wr = Math.round((s.wins / s.count) * 100);
                      return (
                        <div
                          key={s.tag}
                          className={`px-2 py-1 rounded border ${
                            s.pnl >= 0
                              ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
                              : 'border-rose-500/35 bg-rose-500/10 text-rose-300'
                          }`}
                        >
                          {s.tag}: {fmtSignedDollars(s.pnl)} ({wr}% · {s.count}t)
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* #101 Clickable Calendar Day Drilldown Drawer & Daily Journal Notes */}
          {selectedDayKey && (
            <div className="dc-subpanel border border-sky-500/40 rounded p-3.5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--dc-border)] pb-2">
                <div className="flex items-center gap-2 text-xs font-mono">
                  <StickyNote className="w-3.5 h-3.5 text-amber-400" />
                  <span className="font-semibold text-slate-100">{selectedDayKey} Session Drilldown</span>
                  {selectedDayRecord ? (
                    <span className={selectedDayRecord.pnl >= 0 ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                      {fmtSignedDollars(selectedDayRecord.pnl)} ({selectedDayRecord.wins}/{selectedDayRecord.count} wins)
                    </span>
                  ) : (
                    <span className="text-slate-500">0 closed trades on this day</span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedDayKey(null)}
                  className="p-1 rounded text-slate-400 hover:text-white"
                  aria-label="Close day drilldown"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-[1.35fr_0.65fr] gap-3">
                <div className="overflow-x-auto max-h-48 overflow-y-auto border border-[var(--dc-border)] rounded bg-[#090c12]">
                  {!selectedDayRecord || selectedDayRecord.trades.length === 0 ? (
                    <div className="py-6 text-center text-xs text-slate-500">
                      No executions recorded on {selectedDayKey}.
                    </div>
                  ) : (
                    <table className="w-full text-[11px] text-left font-mono tabular-nums">
                      <thead className="bg-[#111622] text-slate-400 border-b border-[var(--dc-border)] sticky top-0">
                        <tr>
                          <th className="py-1.5 px-2.5">Exit ({getTimezoneSuffix(timezone)})</th>
                          <th className="py-1.5 px-2.5">Side</th>
                          <th className="py-1.5 px-2.5 text-right">Entry → Exit</th>
                          <th className="py-1.5 px-2.5 text-right">R</th>
                          <th className="py-1.5 px-2.5 text-right">PnL</th>
                          <th className="py-1.5 px-2.5">Reason</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--dc-border)]">
                        {selectedDayRecord.trades.map((tr) => {
                          const rMult = rAnalytics.rMap.get(tr.id) ?? 0;
                          return (
                            <tr key={tr.id} className="hover:bg-slate-800/30">
                              <td className="py-1 px-2.5 text-slate-400">{formatZoneStamp(tr.exitTime, timezone)}</td>
                              <td className={`py-1 px-2.5 font-semibold ${tr.side === 'LONG' ? 'text-emerald-400' : 'text-rose-400'}`}>
                                {tr.symbol} {tr.side} ×{tr.qty}
                              </td>
                              <td className="py-1 px-2.5 text-right text-slate-300">
                                {tr.entryPrice.toFixed(2)} → {tr.exitPrice.toFixed(2)}
                              </td>
                              <td className={`py-1 px-2.5 text-right ${rMult >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                                {rMult >= 0 ? '+' : ''}{rMult.toFixed(2)}R
                              </td>
                              <td className={`py-1 px-2.5 text-right font-semibold ${tr.pnlDollars >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                                {fmtSignedDollars(tr.pnlDollars)}
                              </td>
                              <td className="py-1 px-2.5 text-slate-400">{tr.reason || '—'}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  )}
                </div>

                <div className="space-y-1.5">
                  <label className="text-[11px] font-medium text-slate-300 flex items-center justify-between">
                    <span>Daily Session Journal Note ({selectedDayKey})</span>
                    <span className="text-[10px] text-emerald-400 font-mono">Auto-saved</span>
                  </label>
                  <textarea
                    rows={4}
                    value={dailyNotes[selectedDayKey] || ''}
                    onChange={(e) =>
                      setDailyNotes((prev) => ({
                        ...prev,
                        [selectedDayKey]: e.target.value,
                      }))
                    }
                    placeholder="Market regime notes, emotional discipline check, GEX wall behavior..."
                    className="w-full p-2 rounded border border-[var(--dc-border)] bg-[#090c12] text-xs text-slate-200 focus:outline-none focus:border-sky-500"
                  />
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
