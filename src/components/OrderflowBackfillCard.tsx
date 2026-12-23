import React, { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  CloudDownload,
  Loader2,
  RefreshCw,
} from 'lucide-react';

interface ProviderCoverageRow {
  symbol: 'NQ' | 'ES' | 'GC' | 'BTC';
  dukascopy: {
    supported: boolean;
    instrument: string | null;
    earliestDate: string | null;
    cachedDays: string[];
  };
  binanceAgg: {
    supported: boolean;
    pair: string | null;
    earliestDate: string | null;
    cachedDays: string[];
  };
  alpacaIex: {
    supported: boolean;
    etf: string | null;
    earliestDate: string | null;
    cachedDays: string[];
  };
}

interface ProvidersStatusResponse {
  alpacaConfigured: boolean;
  alpacaFeed: string;
  coverage: ProviderCoverageRow[];
}

interface OrderflowBackfillCardProps {
  onImported: () => void;
}

function defaultDates(): { start: string; end: string } {
  const end = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const start = new Date(Date.now() - 5 * 86_400_000).toISOString().slice(0, 10);
  return { start, end };
}

export const OrderflowBackfillCard: React.FC<OrderflowBackfillCardProps> = ({ onImported }) => {
  const initDates = defaultDates();
  const [symbol, setSymbol] = useState<'NQ' | 'ES' | 'GC' | 'BTC'>('NQ');
  const [startDate, setStartDate] = useState(initDates.start);
  const [endDate, setEndDate] = useState(initDates.end);
  const [binanceSource, setBinanceSource] = useState<'spot' | 'futures_um'>('spot');
  const [includeQuotes, setIncludeQuotes] = useState(true);

  const [status, setStatus] = useState<ProvidersStatusResponse | null>(null);
  const [busyProvider, setBusyProvider] = useState<string | null>(null);
  const [note, setNote] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const loadStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/orderflow/providers-status');
      if (!res.ok) return;
      const json = (await res.json()) as ProvidersStatusResponse;
      setStatus(json);
    } catch {
      // ignore transient error
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  useEffect(() => {
    setNote(null);
  }, [symbol, startDate, endDate, includeQuotes]);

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
        text: `Dukascopy ${symbol}: saved ${json.daysSaved ?? 0} new day(s) (${json.daysAlreadyCached ?? 0} cached · ${(json.rawTicksProcessed ?? 0).toLocaleString()} raw ticks → ${(json.aggregatedTicksSaved ?? 0).toLocaleString()} footprint bins).`,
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
        text: `Alpaca IEX ${json.etf}: saved ${json.daysSaved ?? 0} new day(s) (${json.daysAlreadyCached ?? 0} cached · ${(json.rawTradesProcessed ?? 0).toLocaleString()} trades → ${(json.aggregatedTicksSaved ?? 0).toLocaleString()} footprint bins).`,
      });
      await loadStatus();
      onImported();
    } catch (err) {
      setNote({ kind: 'err', text: err instanceof Error ? err.message : 'Alpaca IEX import failed.' });
    } finally {
      setBusyProvider(null);
    }
  };

  return (
    <div className="rounded-lg border border-[var(--dc-border)] dc-subpanel p-3.5 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h4 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
            Free Historical Orderflow &amp; Footprint Importers
          </h4>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            Pull multi-year footprint history into <span className="font-mono">data/Candles/</span> for charts &amp; backtests. Max 31 days per run.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadStatus()}
          className="inline-flex items-center gap-1 px-2 py-1 rounded border border-[var(--dc-border)] text-[10.5px] text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white"
          title="Refresh cached provider counts"
        >
          <RefreshCw className="w-3 h-3" />
          <span>Sync counts</span>
        </button>
      </div>

      {/* Controls row */}
      <div className="flex flex-wrap items-end gap-2.5">
        <label className="space-y-1">
          <span className="block text-[10px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">
            Market
          </span>
          <select
            value={symbol}
            onChange={(e) => setSymbol(e.target.value as 'NQ' | 'ES' | 'GC' | 'BTC')}
            className="px-2.5 py-1.5 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0b0e14] text-xs font-mono text-slate-900 dark:text-slate-100"
          >
            <option value="NQ">NQ (Nasdaq-100)</option>
            <option value="ES">ES (S&amp;P 500)</option>
            <option value="GC">GC (Gold)</option>
            <option value="BTC">BTC (Bitcoin)</option>
          </select>
        </label>

        <label className="space-y-1">
          <span className="block text-[10px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">
            Start Date
          </span>
          <input
            type="date"
            value={startDate}
            onChange={(e) => setStartDate(e.target.value)}
            className="px-2.5 py-1.5 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0b0e14] text-xs font-mono text-slate-900 dark:text-slate-100"
          />
        </label>

        <label className="space-y-1">
          <span className="block text-[10px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">
            End Date
          </span>
          <input
            type="date"
            value={endDate}
            onChange={(e) => setEndDate(e.target.value)}
            className="px-2.5 py-1.5 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0b0e14] text-xs font-mono text-slate-900 dark:text-slate-100"
          />
        </label>
      </div>

      {/* 3 Free Provider Action Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
        {/* 1. Dukascopy Tick Proxy */}
        <div className="rounded border border-[var(--dc-border)] bg-white/60 dark:bg-[#0b0e14] p-2.5 flex flex-col justify-between gap-2">
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-1">
              <span className="text-[11.5px] font-semibold text-slate-900 dark:text-slate-100">
                Dukascopy Tick Proxy
              </span>
              <span className="text-[9.5px] font-mono px-1.5 py-0.5 rounded border border-emerald-500/35 bg-emerald-500/10 text-emerald-500 dark:text-emerald-400">
                FREE · NO KEY
              </span>
            </div>
            <p className="text-[10.5px] text-slate-500 dark:text-slate-400 leading-snug">
              {activeCov?.dukascopy.supported
                ? `${activeCov.dukascopy.instrument} · ${activeCov.dukascopy.earliestDate}+ · ${activeCov.dukascopy.cachedDays.length} day(s) cached`
                : 'Applies to NQ (2013+), ES (2012+), and GC (2003+).'}
            </p>
          </div>
          <button
            type="button"
            disabled={!activeCov?.dukascopy.supported || busyProvider !== null}
            onClick={() => void runDukascopyImport()}
            className="inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded bg-sky-600 hover:bg-sky-500 text-white text-[11px] font-semibold disabled:opacity-45 transition-colors"
          >
            {busyProvider === 'dukascopy' ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <CloudDownload className="w-3.5 h-3.5" />
            )}
            <span>{busyProvider === 'dukascopy' ? 'Downloading...' : 'Download Ticks'}</span>
          </button>
        </div>

        {/* 2. Binance Vision aggTrades */}
        <div className="rounded border border-[var(--dc-border)] bg-white/60 dark:bg-[#0b0e14] p-2.5 flex flex-col justify-between gap-2">
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-1">
              <span className="text-[11.5px] font-semibold text-slate-900 dark:text-slate-100">
                Binance Vision aggTrades
              </span>
              <span className="text-[9.5px] font-mono px-1.5 py-0.5 rounded border border-emerald-500/35 bg-emerald-500/10 text-emerald-500 dark:text-emerald-400">
                FREE · EXACT
              </span>
            </div>
            <p className="text-[10.5px] text-slate-500 dark:text-slate-400 leading-snug">
              {activeCov?.binanceAgg.supported
                ? `${activeCov.binanceAgg.pair} · ${activeCov.binanceAgg.earliestDate}+ · ${activeCov.binanceAgg.cachedDays.length} day(s) cached`
                : 'Applies to BTC (BTCUSDT 2017+) & GC (PAXGUSDT 2020+).'}
            </p>
            {activeCov?.binanceAgg.supported && symbol === 'BTC' && (
              <select
                value={binanceSource}
                onChange={(e) => setBinanceSource(e.target.value as 'spot' | 'futures_um')}
                className="w-full px-2 py-1 rounded border border-[var(--dc-border)] bg-white dark:bg-[#111622] text-[10.5px] font-mono text-slate-800 dark:text-slate-200"
              >
                <option value="spot">Spot (2017+)</option>
                <option value="futures_um">USDS-M Futures (2020+)</option>
              </select>
            )}
          </div>
          <button
            type="button"
            disabled={!activeCov?.binanceAgg.supported || busyProvider !== null}
            onClick={() => void runBinanceAggImport()}
            className="inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded bg-amber-600 hover:bg-amber-500 text-white text-[11px] font-semibold disabled:opacity-45 transition-colors"
          >
            {busyProvider === 'binance' ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <CloudDownload className="w-3.5 h-3.5" />
            )}
            <span>{busyProvider === 'binance' ? 'Syncing...' : 'Sync AggTrades'}</span>
          </button>
        </div>

        {/* 3. Alpaca Free IEX Trades & Quotes */}
        <div className="rounded border border-[var(--dc-border)] bg-white/60 dark:bg-[#0b0e14] p-2.5 flex flex-col justify-between gap-2">
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-1">
              <span className="text-[11.5px] font-semibold text-slate-900 dark:text-slate-100">
                Alpaca IEX Trades
              </span>
              <span
                className={`text-[9.5px] font-mono px-1.5 py-0.5 rounded border inline-flex items-center gap-1 ${
                  alpacaOn
                    ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-500 dark:text-emerald-400'
                    : 'border-[var(--dc-border)] text-slate-500 dark:text-slate-400'
                }`}
              >
                {alpacaOn && <CheckCircle2 className="w-2.5 h-2.5" />}
                {alpacaOn ? 'FREE · READY' : 'FREE KEY'}
              </span>
            </div>
            <p className="text-[10.5px] text-slate-500 dark:text-slate-400 leading-snug">
              {activeCov?.alpacaIex.supported
                ? `${activeCov.alpacaIex.etf} (${status?.alpacaFeed || 'iex'}) · 2016+ · ${activeCov.alpacaIex.cachedDays.length} day(s) cached`
                : 'Applies to NQ (QQQ), ES (SPY), and GC (GLD).'}
            </p>
            {activeCov?.alpacaIex.supported && (
              <label className="inline-flex items-center gap-1.5 text-[10.5px] text-slate-600 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeQuotes}
                  onChange={(e) => setIncludeQuotes(e.target.checked)}
                  className="rounded border-[var(--dc-border)]"
                />
                <span>Match bid/ask quotes (Lee-Ready)</span>
              </label>
            )}
            {!alpacaOn && activeCov?.alpacaIex.supported && (
              <p className="text-[10px] text-slate-500 dark:text-slate-400">
                Uses your free <span className="font-mono">ALPACA_API_KEY</span> / <span className="font-mono">ALPACA_API_SECRET</span> (same key as Alpaca 5m options).
              </p>
            )}
          </div>
          <button
            type="button"
            disabled={!activeCov?.alpacaIex.supported || !alpacaOn || busyProvider !== null}
            onClick={() => void runAlpacaIexImport()}
            className="inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-semibold disabled:opacity-45 transition-colors"
          >
            {busyProvider === 'alpaca' ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <CloudDownload className="w-3.5 h-3.5" />
            )}
            <span>{busyProvider === 'alpaca' ? 'Importing...' : 'Import IEX'}</span>
          </button>
        </div>
      </div>

      {note && (
        <div
          className={`rounded border px-3 py-1.5 text-[11px] ${
            note.kind === 'ok'
              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-500 dark:text-emerald-300'
              : 'border-rose-500/40 bg-rose-500/10 text-rose-500 dark:text-rose-300'
          }`}
        >
          {note.text}
        </div>
      )}
    </div>
  );
};
