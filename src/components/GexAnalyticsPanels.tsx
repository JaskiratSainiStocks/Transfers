import { useEffect, useMemo, useState } from 'react';
import type { ChartTimezone, IntradayGexMigrationPoint } from '../lib/quantMath';
import { getZoneParts } from './chart/chartTimeAndSession';

type MigrationBucketTf = '1m' | '5m' | '15m' | '1h' | '4h';

const BUCKET_OPTIONS: Array<{ id: MigrationBucketTf; label: string; ms: number }> = [
  { id: '1m', label: '1m Live', ms: 60_000 },
  { id: '5m', label: '5m', ms: 300_000 },
  { id: '15m', label: '15m', ms: 900_000 },
  { id: '1h', label: '1H', ms: 3_600_000 },
  { id: '4h', label: '4H', ms: 14_400_000 },
];

function fmtPx(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v) || v === 0) return '—';
  const digits = Math.abs(v) >= 1000 ? 1 : 2;
  return v.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function fmtMillions(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const m = v / 1_000_000;
  return `${m >= 0 ? '+' : ''}${m.toFixed(1)}M`;
}

export function GexMigrationTracker({
  symbol,
  timezone = 'ET',
}: {
  symbol: string;
  timezone?: ChartTimezone;
}) {
  const [points, setPoints] = useState<IntradayGexMigrationPoint[]>([]);
  const [tf, setTf] = useState<MigrationBucketTf>('1m');

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const res = await fetch(`/api/gex/migration?symbol=${encodeURIComponent(symbol)}`);
        if (!res.ok) return;
        const data = await res.json();
        if (!active) return;
        setPoints(Array.isArray(data.points) ? data.points : []);
      } catch {
        // ignore
      }
    };
    void load();
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void load();
    }, 15_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [symbol]);

  const bucketedPoints = useMemo(() => {
    if (!points.length) return [];
    const stepMs = BUCKET_OPTIONS.find((b) => b.id === tf)?.ms ?? 60_000;
    const map = new Map<number, IntradayGexMigrationPoint>();
    for (const pt of points) {
      const bucketKey = Math.floor(pt.t / stepMs) * stepMs;
      map.set(bucketKey, pt);
    }
    return [...map.values()].sort((a, b) => a.t - b.t);
  }, [points, tf]);

  const first = bucketedPoints[0];
  const last = bucketedPoints[bucketedPoints.length - 1];
  const gexDelta = first && last ? last.net_gex - first.net_gex : 0;
  const cwShift = first?.call_wall && last?.call_wall ? last.call_wall - first.call_wall : 0;
  const pwShift = first?.put_wall && last?.put_wall ? last.put_wall - first.put_wall : 0;

  return (
    <section className="dc-panel p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            Intraday GEX &amp; Wall Migration ({symbol})
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Tracks dealer Call Wall, Put Wall, Gamma Flip, and Net GEX shifts ({bucketedPoints.length} intervals · {timezone}).
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {first && last && (
            <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono tabular-nums">
              <span className={cwShift >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                CW Shift {cwShift >= 0 ? '+' : ''}{cwShift.toFixed(1)}
              </span>
              <span className={pwShift >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                PW Shift {pwShift >= 0 ? '+' : ''}{pwShift.toFixed(1)}
              </span>
              <span className={gexDelta >= 0 ? 'text-sky-400' : 'text-amber-400'}>
                Net GEX Δ {fmtMillions(gexDelta)}
              </span>
            </div>
          )}
          <div className="flex items-center gap-0.5 p-0.5 dc-subpanel border border-[var(--dc-border)] rounded">
            {BUCKET_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setTf(opt.id)}
                className={`px-2 py-1 text-[11px] font-mono rounded transition-colors whitespace-nowrap ${
                  tf === opt.id ? 'bg-sky-600 text-white font-semibold' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {bucketedPoints.length === 0 ? (
        <div className="text-xs text-slate-500 py-4 text-center">
          Collecting intraday GEX migration snapshots...
        </div>
      ) : (
        <div className="overflow-x-auto max-h-56 overflow-y-auto border border-[var(--dc-border)] rounded">
          <table className="w-full text-[11px] text-left border-collapse font-mono tabular-nums">
            <thead className="bg-slate-100/80 dark:bg-[#151b26] text-slate-500 dark:text-slate-400 border-b border-[var(--dc-border)] sticky top-0">
              <tr>
                <th className="py-1.5 px-3 font-medium">Time ({timezone})</th>
                <th className="py-1.5 px-3 font-medium text-right">Spot</th>
                <th className="py-1.5 px-3 font-medium text-right">Call Wall</th>
                <th className="py-1.5 px-3 font-medium text-right">Gamma Flip</th>
                <th className="py-1.5 px-3 font-medium text-right">Put Wall</th>
                <th className="py-1.5 px-3 font-medium text-right">Net GEX</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800/70">
              {[...bucketedPoints].reverse().slice(0, 24).map((pt) => {
                const zp = getZoneParts(pt.t, timezone);
                return (
                  <tr key={pt.t}>
                    <td className="py-1 px-3 text-slate-400">{`${zp.monthShort} ${zp.day} ${zp.hh}:${zp.mm}`}</td>
                    <td className="py-1 px-3 text-right text-slate-200">{fmtPx(pt.spot)}</td>
                    <td className="py-1 px-3 text-right text-emerald-400">{fmtPx(pt.call_wall)}</td>
                    <td className="py-1 px-3 text-right text-amber-400">{fmtPx(pt.gamma_flip)}</td>
                    <td className="py-1 px-3 text-right text-rose-400">{fmtPx(pt.put_wall)}</td>
                    <td className={`py-1 px-3 text-right ${pt.net_gex >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                      {fmtMillions(pt.net_gex)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
