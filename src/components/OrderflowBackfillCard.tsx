import React, { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  CloudDownload,
  Loader2,
  RefreshCw,
  Square,
} from 'lucide-react';

interface ProviderSlice {
  supported: boolean;
  instrument?: string | null;
  pair?: string | null;
  etf?: string | null;
  earliestDate: string | null;
  availableDays?: number;
  cachedDays: string[];
  latestDate?: string | null;
  daysBehind?: number | null;
}

interface IvIndexInfo {
  label: string;
  source: string;
  count: number;
  earliestDate: string | null;
  latestDate: string | null;
  latestValue: number | null;
  daysBehind: number | null;
}

interface ProviderCoverageRow {
  symbol: 'NQ' | 'ES' | 'GC' | 'BTC';
  dukascopy: ProviderSlice;
  binanceAgg: ProviderSlice;
  alpacaIex: ProviderSlice;
  ivIndex?: IvIndexInfo | null;
}

interface ProvidersStatusResponse {
  alpacaConfigured: boolean;
  alpacaFeed: string;
  coverage: ProviderCoverageRow[];
}

interface MarketBackfillProgress {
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

interface OrderflowBackfillStatus {
  running: boolean;
  phase: 'idle' | 'candles' | 'dukascopy' | 'binance_agg' | 'done';
  activeSymbol: string | null;
  activeDate: string | null;
  dukascopyTargetDays: number;
  binanceAggTargetDays: number;
  candleMonths: number;
  newDukascopyDaysSaved: number;
  newBinanceAggDaysSaved: number;
  newCandleBarsAdded: number;
  markets: MarketBackfillProgress[];
}

interface OrderflowBackfillCardProps {
  onImported: () => void;
}

function defaultDates(): { start: string; end: string } {
  const end = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const start = new Date(Date.now() - 5 * 86_400_000).toISOString().slice(0, 10);
  return { start, end };
}

function freshnessTone(daysBehind: number | null | undefined): string {
  if (daysBehind === null || daysBehind === undefined) return 'text-slate-500';
  return daysBehind <= 7 ? 'text-emerald-400' : 'text-amber-400';
}

function freshnessLabel(latest: string | null | undefined, daysBehind: number | null | undefined): string {
  if (!latest) return 'Not cached';
  if (daysBehind === null || daysBehind === undefined) return latest;
  return daysBehind === 0 ? `${latest} (today)` : `${latest} (${daysBehind}d ago)`;
}

export const OrderflowBackfillCard: React.FC<OrderflowBackfillCardProps> = ({ onImported }) => {
  const initDates = defaultDates();
  const [symbol, setSymbol] = useState<'NQ' | 'ES' | 'GC' | 'BTC'>('NQ');
  const [startDate, setStartDate] = useState(initDates.start);
  const [endDate, setEndDate] = useState(initDates.end);
  const [binanceSource, setBinanceSource] = useState<'spot' | 'futures_um'>('spot');
  const [includeQuotes, setIncludeQuotes] = useState(true);

  const [status, setStatus] = useState<ProvidersStatusResponse | null>(null);
  const [backfill, setBackfill] = useState<OrderflowBackfillStatus | null>(null);
  const [busyProvider, setBusyProvider] = useState<string | null>(null);
  const [refreshingIv, setRefreshingIv] = useState(false);
  const [note, setNote] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const loadStatus = useCallback(async () => {
    try {
      const [provRes, bfRes] = await Promise.all([
        fetch('/api/orderflow/providers-status'),
        fetch('/api/orderflow/backfill-status'),
      ]);
      if (provRes.ok) {
        setStatus((await provRes.json()) as ProvidersStatusResponse);
      }
      if (bfRes.ok) {
        setBackfill((await bfRes.json()) as OrderflowBackfillStatus);
      }
    } catch {
      // ignore transient error
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  useEffect(() => {
    if (!backfill?.running) return;
    const id = window.setInterval(() => {
      void loadStatus();
    }, 4000);
    return () => window.clearInterval(id);
  }, [backfill?.running, loadStatus]);

  useEffect(() => {
    setNote(null);
  }, [symbol, startDate, endDate, includeQuotes]);

  const startAutoExpand = async (dukascopyDays: number, binanceAggDays: number, candleMonths: number) => {
    setNote(null);
    try {
      const res = await fetch('/api/orderflow/backfill-start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dukascopyDays, binanceAggDays, candleMonths }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
      if (json?.status) setBackfill(json.status as OrderflowBackfillStatus);
      setNote({
        kind: 'ok',
        text: json?.started
          ? `Backfill started: up to ${dukascopyDays.toLocaleString()}d Dukascopy · ${binanceAggDays.toLocaleString()}d Binance aggTrades · ${candleMonths}mo candles (newest-first).`
          : 'A historical backfill is already running.',
      });
    } catch (err) {
      setNote({ kind: 'err', text: err instanceof Error ? err.message : 'Failed to start backfill.' });
    }
  };

  const stopAutoExpand = async () => {
    try {
      const res = await fetch('/api/orderflow/backfill-stop', { method: 'POST' });
      const json = await res.json().catch(() => ({}));
      if (json?.status) setBackfill(json.status as OrderflowBackfillStatus);
      setNote({ kind: 'ok', text: 'Stopping backfill after the current day completes.' });
    } catch {
      // ignore
    }
  };

  const refreshFreeIvIndices = async () => {
    setRefreshingIv(true);
    setNote(null);
    try {
      const res = await fetch('/api/data-sources/refresh-iv', { method: 'POST' });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
      const gvzCnt = json?.gvz?.count ?? 0;
      const dvolCnt = json?.dvol?.count ?? 0;
      setNote({
        kind: 'ok',
        text: `Updated free IV archives: GC GVZ (${gvzCnt.toLocaleString()}d) · BTC DVOL (${dvolCnt.toLocaleString()}d) + triggered BTC rolling 2y options sweep.`,
      });
      await loadStatus();
      onImported();
    } catch (err) {
      setNote({ kind: 'err', text: err instanceof Error ? err.message : 'Failed to refresh IV archives.' });
    } finally {
      setRefreshingIv(false);
    }
  };

  const activeCov = status?.coverage.find((c) => c.symbol === symbol) || null;
  const alpacaOn = Boolean(status?.alpacaConfigured);

  const runDukascopyImport = async () => {
    setBusyProvider('dukascopy');
    setNote(null);
    try {
      const res = await fetch('/api/orderflow/import-dukascopy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol, startDate, endDate }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
      setNote({
        kind: 'ok',
        text: `Dukascopy ${symbol}: saved ${json.daysSaved ?? 0} new day(s) (${json.daysAlreadyCached ?? 0} cached · ${(json.aggregatedTicksSaved ?? 0).toLocaleString()} footprint bins).`,
      });
      await loadStatus();
      onImported();
    } catch (err) {
      setNote({ kind: 'err', text: err instanceof Error ? err.message : 'Dukascopy import failed.' });
    } finally {
      setBusyProvider(null);
    }
  };

  const runBinanceAggImport = async () => {
    setBusyProvider('binance');
    setNote(null);
    try {
      const res = await fetch('/api/orderflow/import-binance-agg', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol, startDate, endDate, source: binanceSource }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
      setNote({
        kind: 'ok',
        text: `Binance Vision ${json.pair}: synced ${json.daysSynced ?? 0} new day(s) (${json.daysAlreadyCached ?? 0} cached · ${(json.aggregatedTicksSaved ?? 0).toLocaleString()} footprint bins).`,
      });
      await loadStatus();
      onImported();
    } catch (err) {
      setNote({ kind: 'err', text: err instanceof Error ? err.message : 'Binance aggTrades sync failed.' });
    } finally {
      setBusyProvider(null);
    }
  };

  const runAlpacaIexImport = async () => {
    setBusyProvider('alpaca');
    setNote(null);
    try {
      const res = await fetch('/api/orderflow/import-alpaca-iex', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol, startDate, endDate, includeQuotes }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
      setNote({
        kind: 'ok',
        text: `Alpaca IEX ${json.etf}: saved ${json.daysSaved ?? 0} new day(s) (${json.daysAlreadyCached ?? 0} cached · ${(json.aggregatedTicksSaved ?? 0).toLocaleString()} footprint bins).`,
      });
      await loadStatus();
      onImported();
    } catch (err) {
      setNote({ kind: 'err', text: err instanceof Error ? err.message : 'Alpaca IEX import failed.' });
    } finally {
      setBusyProvider(null);
    }
  };

  const presets = [
    { label: '30d', duk: 30, bin: 14, mo: 18 },
    { label: '90d', duk: 90, bin: 45, mo: 24 },
    { label: '1Y', duk: 365, bin: 180, mo: 36 },
    { label: '2,000d', duk: 2000, bin: 2000, mo: 84, primary: true },
  ];

  return (
    <div className="rounded-lg border border-[var(--dc-border)] dc-subpanel overflow-hidden">
      {/* Header & Expansion Presets */}
      <div className="px-4 py-3 border-b border-[var(--dc-border)] bg-slate-100/60 dark:bg-[#111622] flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-slate-900 dark:text-slate-100">
              Free Historical Backfill Console
            </h4>
            {backfill?.running ? (
              <span className="inline-flex items-center gap-1 text-[10.5px] font-mono text-sky-400">
                <Loader2 className="w-3 h-3 animate-spin" />
                <span>
                  {backfill.phase === 'candles' ? 'Candles' : backfill.phase === 'dukascopy' ? 'Dukascopy' : 'Binance'}
                  {backfill.activeSymbol ? ` · ${backfill.activeSymbol}` : ''}
                  {backfill.activeDate ? ` · ${backfill.activeDate}` : ''}
                </span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 text-[10.5px] font-mono text-emerald-400">
                <CheckCircle2 className="w-3 h-3" />
                <span>Forever Free · No Trial</span>
              </span>
            )}
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            Resumable newest-first expansion keeps every archive within 7 days of today while scaling to 2,000+ days.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {backfill?.running ? (
            <button
              type="button"
              onClick={() => void stopAutoExpand()}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-rose-500/40 bg-rose-500/10 text-rose-400 text-[11px] font-semibold hover:bg-rose-500/20"
            >
              <Square className="w-2.5 h-2.5 fill-current" />
              <span>Stop Run</span>
            </button>
          ) : (
            presets.map((p) => (
              <button
                key={p.label}
                type="button"
                onClick={() => void startAutoExpand(p.duk, p.bin, p.mo)}
                className={`px-2.5 py-1 rounded text-[11px] font-mono transition-colors ${
                  p.primary
                    ? 'bg-sky-600 hover:bg-sky-500 text-white font-semibold'
                    : 'border border-[var(--dc-border)] bg-white dark:bg-[#0b0e14] text-slate-700 dark:text-slate-200 hover:border-sky-500/50'
                }`}
              >
                {p.label}
              </button>
            ))
          )}
          <button
            type="button"
            disabled={refreshingIv}
            onClick={() => void refreshFreeIvIndices()}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0b0e14] text-[11px] text-slate-700 dark:text-slate-200 hover:border-emerald-500/50 disabled:opacity-50"
            title="Refresh FRED GVZCLS (GC) & Deribit DVOL (BTC) + rolling 2y BTC options"
          >
            <RefreshCw className={`w-3 h-3 ${refreshingIv ? 'animate-spin' : ''}`} />
            <span>Sync IV</span>
          </button>
        </div>
      </div>

      <div className="p-4 space-y-4">
        {/* Compact 4-Market Coverage Matrix */}
        {status && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
            {status.coverage.map((row) => (
              <div
                key={row.symbol}
                className="rounded-md border border-[var(--dc-border)] bg-white/70 dark:bg-[#0b0e14] p-3 space-y-1.5"
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold font-mono text-slate-900 dark:text-slate-100">
                    {row.symbol}
                  </span>
                  <span
                    className={`text-[10px] font-mono ${freshnessTone(
                      row.binanceAgg.supported && row.binanceAgg.cachedDays.length > 0
                        ? row.binanceAgg.daysBehind
                        : row.dukascopy.daysBehind,
                    )}`}
                  >
                    {row.dukascopy.cachedDays.length > 0 || row.binanceAgg.cachedDays.length > 0
                      ? 'Cached'
                      : 'Pending'}
                  </span>
                </div>

                <div className="space-y-1 text-[10.5px] font-mono text-slate-500 dark:text-slate-400">
                  {row.dukascopy.supported && (
                    <div className="flex items-center justify-between gap-2">
                      <span>Duka ({row.dukascopy.instrument?.slice(0, 6)})</span>
                      <span className="text-slate-800 dark:text-slate-200 tabular-nums">
                        {row.dukascopy.cachedDays.length.toLocaleString()}d
                        {row.dukascopy.availableDays
                          ? ` / ${row.dukascopy.availableDays.toLocaleString()}d`
                          : ''}
                      </span>
                    </div>
                  )}
                  {row.binanceAgg.supported && (
                    <div className="flex items-center justify-between gap-2">
                      <span>Binance ({row.binanceAgg.pair?.replace('USDT', '')})</span>
                      <span className="text-slate-800 dark:text-slate-200 tabular-nums">
                        {row.binanceAgg.cachedDays.length.toLocaleString()}d
                        {row.binanceAgg.availableDays
                          ? ` / ${row.binanceAgg.availableDays.toLocaleString()}d`
                          : ''}
                      </span>
                    </div>
                  )}
                  {row.ivIndex && (
                    <div className="flex items-center justify-between gap-2">
                      <span>{row.symbol === 'GC' ? 'FRED GVZ' : 'BTC DVOL'}</span>
                      <span className="text-emerald-400 tabular-nums">
                        {row.ivIndex.count.toLocaleString()}d
                      </span>
                    </div>
                  )}
                  <div className="pt-1 border-t border-[var(--dc-border)]/60 flex items-center justify-between gap-1 text-[10px]">
                    <span>Latest</span>
                    <span
                      className={freshnessTone(
                        row.binanceAgg.latestDate && (!row.dukascopy.latestDate || row.binanceAgg.latestDate >= row.dukascopy.latestDate)
                          ? row.binanceAgg.daysBehind
                          : row.dukascopy.daysBehind,
                      )}
                    >
                      {freshnessLabel(
                        row.binanceAgg.latestDate && (!row.dukascopy.latestDate || row.binanceAgg.latestDate >= row.dukascopy.latestDate)
                          ? row.binanceAgg.latestDate
                          : row.dukascopy.latestDate,
                        row.binanceAgg.latestDate && (!row.dukascopy.latestDate || row.binanceAgg.latestDate >= row.dukascopy.latestDate)
                          ? row.binanceAgg.daysBehind
                          : row.dukascopy.daysBehind,
                      )}
                    </span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Targeted Range Importer */}
        <div className="pt-3 border-t border-[var(--dc-border)]/70 space-y-3">
          <div className="flex flex-wrap items-end gap-2.5">
            <label className="space-y-1">
              <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-400">
                Market
              </span>
              <select
                value={symbol}
                onChange={(e) => setSymbol(e.target.value as 'NQ' | 'ES' | 'GC' | 'BTC')}
                className="px-2.5 py-1.5 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0b0e14] text-xs font-mono text-slate-900 dark:text-slate-100"
              >
                <option value="NQ">NQ — Nasdaq-100</option>
                <option value="ES">ES — S&amp;P 500</option>
                <option value="GC">GC — Gold</option>
                <option value="BTC">BTC — Bitcoin</option>
              </select>
            </label>

            <label className="space-y-1">
              <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-400">
                Start
              </span>
              <input
                type="date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                className="px-2.5 py-1.5 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0b0e14] text-xs font-mono text-slate-900 dark:text-slate-100"
              />
            </label>

            <label className="space-y-1">
              <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-400">
                End
              </span>
              <input
                type="date"
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                className="px-2.5 py-1.5 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0b0e14] text-xs font-mono text-slate-900 dark:text-slate-100"
              />
            </label>

            {activeCov?.binanceAgg.supported && symbol === 'BTC' && (
              <label className="space-y-1">
                <span className="block text-[10px] font-medium uppercase tracking-wider text-slate-400">
                  Binance Feed
                </span>
                <select
                  value={binanceSource}
                  onChange={(e) => setBinanceSource(e.target.value as 'spot' | 'futures_um')}
                  className="px-2.5 py-1.5 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0b0e14] text-xs font-mono text-slate-900 dark:text-slate-100"
                >
                  <option value="spot">Spot (2017+)</option>
                  <option value="futures_um">Futures UM (2020+)</option>
                </select>
              </label>
            )}

            {activeCov?.alpacaIex.supported && (
              <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-300 pb-2 pl-1 cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeQuotes}
                  onChange={(e) => setIncludeQuotes(e.target.checked)}
                  className="rounded border-[var(--dc-border)]"
                />
                <span>Match quotes</span>
              </label>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
            <button
              type="button"
              disabled={!activeCov?.dukascopy.supported || busyProvider !== null}
              onClick={() => void runDukascopyImport()}
              className="flex items-center justify-between gap-2 px-3 py-2 rounded-md border border-[var(--dc-border)] bg-white dark:bg-[#0b0e14] hover:border-sky-500/50 text-left disabled:opacity-40 transition-colors"
            >
              <div className="min-w-0">
                <div className="text-[11.5px] font-semibold text-slate-900 dark:text-slate-100 truncate">
                  Dukascopy Ticks
                </div>
                <div className="text-[10px] font-mono text-slate-500 dark:text-slate-400 truncate">
                  {activeCov?.dukascopy.supported
                    ? `${activeCov.dukascopy.instrument} · ${activeCov.dukascopy.earliestDate}+`
                    : 'NQ, ES, GC, BTC'}
                </div>
              </div>
              {busyProvider === 'dukascopy' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-400 shrink-0" />
              ) : (
                <CloudDownload className="w-3.5 h-3.5 text-sky-400 shrink-0" />
              )}
            </button>

            <button
              type="button"
              disabled={!activeCov?.binanceAgg.supported || busyProvider !== null}
              onClick={() => void runBinanceAggImport()}
              className="flex items-center justify-between gap-2 px-3 py-2 rounded-md border border-[var(--dc-border)] bg-white dark:bg-[#0b0e14] hover:border-amber-500/50 text-left disabled:opacity-40 transition-colors"
            >
              <div className="min-w-0">
                <div className="text-[11.5px] font-semibold text-slate-900 dark:text-slate-100 truncate">
                  Binance Vision aggTrades
                </div>
                <div className="text-[10px] font-mono text-slate-500 dark:text-slate-400 truncate">
                  {activeCov?.binanceAgg.supported
                    ? `${activeCov.binanceAgg.pair} · ${activeCov.binanceAgg.earliestDate}+`
                    : 'BTC & GC (PAXG) only'}
                </div>
              </div>
              {busyProvider === 'binance' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400 shrink-0" />
              ) : (
                <CloudDownload className="w-3.5 h-3.5 text-amber-400 shrink-0" />
              )}
            </button>

            <button
              type="button"
              disabled={!activeCov?.alpacaIex.supported || !alpacaOn || busyProvider !== null}
              onClick={() => void runAlpacaIexImport()}
              className="flex items-center justify-between gap-2 px-3 py-2 rounded-md border border-[var(--dc-border)] bg-white dark:bg-[#0b0e14] hover:border-emerald-500/50 text-left disabled:opacity-40 transition-colors"
            >
              <div className="min-w-0">
                <div className="text-[11.5px] font-semibold text-slate-900 dark:text-slate-100 truncate">
                  Alpaca IEX Trades
                </div>
                <div className="text-[10px] font-mono text-slate-500 dark:text-slate-400 truncate">
                  {activeCov?.alpacaIex.supported
                    ? alpacaOn
                      ? `${activeCov.alpacaIex.etf} · ${status?.alpacaFeed || 'iex'} · 2016+`
                      : 'Free ALPACA key optional'
                    : 'NQ, ES, GC only'}
                </div>
              </div>
              {busyProvider === 'alpaca' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-400 shrink-0" />
              ) : (
                <CloudDownload className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              )}
            </button>
          </div>
        </div>

        {note && (
          <div
            className={`rounded-md border px-3 py-2 text-[11px] font-mono ${
              note.kind === 'ok'
                ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-400'
                : 'border-rose-500/35 bg-rose-500/10 text-rose-400'
            }`}
          >
            {note.text}
          </div>
        )}
      </div>
    </div>
  );
};
