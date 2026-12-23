import { useMemo, useState } from 'react';
import { Activity, Pin, PinOff } from 'lucide-react';
import {
  resolveActiveGexView,
  type ChartTimezone,
  type GexExpiryFilter,
  type GexFeedMode,
  type HistoricalGexLookup,
  type PublicSnapshot,
} from '../lib/quantMath';
import { formatZoneStamp } from './chart/chartTimeAndSession';
import { CrossProxyBasisChart } from './CrossProxyBasisChart';
import { GexHeatmap3D } from './GexHeatmap3D';
import { GexProfileChart } from './GexProfileChart';
import { GexMigrationTracker } from './GexAnalyticsPanels';
import { HistoricalGexPanel } from './HistoricalGexPanel';
import { OptionsChainMatrix } from './OptionsChainMatrix';
import { VixCorrelationChart } from './VixCorrelationChart';

export interface GreeksWorkspaceProps {
  symbol: string;
  snapshot: PublicSnapshot | null;
  timezone: ChartTimezone;
  gexFeedMode: GexFeedMode;
  onGexFeedModeChange: (mode: GexFeedMode) => void;
  gexExpiry: GexExpiryFilter;
  onGexExpiryChange: (exp: GexExpiryFilter) => void;
  pinnedStrikes: number[];
  onTogglePinStrike: (strike: number) => void;
  onClearPinnedStrikes: () => void;
  cloudPrefs?: Record<string, unknown>;
  onCloudPrefsChange?: (prefs: Record<string, unknown>) => void;
}

function fmtCompactMoney(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  const abs = Math.abs(val);
  const sign = val < 0 ? '-' : '+';
  if (abs >= 1_000_000_000) return `${sign}$${(abs / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1)}K`;
  return `${sign}$${abs.toFixed(0)}`;
}

function fmtPrice(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val) || val === 0) return '—';
  const digits = Math.abs(val) < 10 ? 3 : 2;
  return val.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function GreeksWorkspace({
  symbol,
  snapshot,
  timezone,
  gexFeedMode,
  onGexFeedModeChange,
  gexExpiry,
  onGexExpiryChange,
  pinnedStrikes,
  onTogglePinStrike,
  onClearPinnedStrikes,
  cloudPrefs,
  onCloudPrefsChange,
}: GreeksWorkspaceProps) {
  const [historicalGexReplay, setHistoricalGexReplay] = useState<HistoricalGexLookup | null>(null);
  const [show3dHeatmap, setShow3dHeatmap] = useState<boolean>(true);
  const [showGammaMatrix, setShowGammaMatrix] = useState<boolean>(true);
  const [showGreekProfile, setShowGreekProfile] = useState<boolean>(true);
  const [showHistGex, setShowHistGex] = useState<boolean>(false);
  const [showMigration, setShowMigration] = useState<boolean>(true);
  const [showBasisTracker, setShowBasisTracker] = useState<boolean>(true);
  const [showVixCorr, setShowVixCorr] = useState<boolean>(false);
  const [showChain, setShowChain] = useState<boolean>(false);

  const hasStrikeReplay = Boolean(historicalGexReplay && historicalGexReplay.gex_levels_top.length > 0);
  const correlatedGex = useMemo(() => resolveActiveGexView(snapshot, gexFeedMode), [snapshot, gexFeedMode]);
  const delayedView = useMemo(() => resolveActiveGexView(snapshot, 'delayed'), [snapshot]);
  const staticView = useMemo(() => resolveActiveGexView(snapshot, 'static'), [snapshot]);

  const mappedSpot =
    snapshot?.spots_by_symbol?.[symbol]?.price ||
    (snapshot?.active_symbol === symbol ? snapshot?.spots?.NQ?.price : 0) ||
    0;
  const underlyingSpot =
    snapshot?.active_symbol === symbol
      ? snapshot?.dealer_exposure?.spot_used || snapshot?.spots?.QQQ?.price || 0
      : 0;
  const activeMappedSpot = hasStrikeReplay && historicalGexReplay!.spot > 0 ? historicalGexReplay!.spot : mappedSpot;
  const activeCallWall = hasStrikeReplay ? historicalGexReplay!.call_wall_nq : correlatedGex.callWallNq;
  const activePutWall = hasStrikeReplay ? historicalGexReplay!.put_wall_nq : correlatedGex.putWallNq;
  const activeFlip = hasStrikeReplay ? historicalGexReplay!.gamma_flip_nq : correlatedGex.gammaFlipNq;
  const activeNetGex = hasStrikeReplay ? historicalGexReplay!.net_gex : correlatedGex.netGex;
  const activeNetDex = hasStrikeReplay ? historicalGexReplay!.net_dex : correlatedGex.netDex;
  const activeGexRows = hasStrikeReplay ? historicalGexReplay!.gex_levels_top : correlatedGex.gexLevelsTop;
  const activeGexSurface =
    hasStrikeReplay && historicalGexReplay!.gex_surface.length > 0
      ? historicalGexReplay!.gex_surface
      : correlatedGex.gexSurface;
  const activeFeedBadge = hasStrikeReplay ? 'HISTORICAL REPLAY' : correlatedGex.feedBadge;

  const gp = snapshot?.greeks_profile;
  const isCustomFeedOrReplay = hasStrikeReplay || gexFeedMode === 'static';

  // Correlate higher-order Greek KPIs and expiry buckets directly with activeGexRows / activeGexSurface
  const derivedGreeks = useMemo(() => {
    const hasPerStrike = activeGexRows.some(
      (r) => typeof r.vanna === 'number' || typeof r.charm === 'number' || typeof r.speed === 'number',
    );
    const vannaNet = hasPerStrike
      ? activeGexRows.reduce((s, r) => s + (r.vanna ?? 0), 0)
      : isCustomFeedOrReplay
        ? null
        : (gp?.vanna_net ?? null);
    const charmNet = hasPerStrike
      ? activeGexRows.reduce((s, r) => s + (r.charm ?? 0), 0)
      : isCustomFeedOrReplay
        ? null
        : (gp?.charm_net ?? null);
    const speedNet = activeGexRows.some((r) => typeof r.speed === 'number')
      ? activeGexRows.reduce((s, r) => s + (r.speed ?? 0), 0)
      : isCustomFeedOrReplay
        ? null
        : (gp?.speed_net ?? null);

    let zeroDteGex: number | null = gp?.zero_dte_gex ?? null;
    let weeklyGex: number | null = gp?.weekly_gex ?? null;
    let monthlyGex: number | null = gp?.monthly_gex ?? null;
    let byExpiry = gp?.by_expiry_stack || [];

    if (activeGexSurface.length > 0) {
      let z0 = 0;
      let wk = 0;
      let mo = 0;
      const map = new Map<number, { strike: number; nq_strike: number; dte0: number; weekly: number; monthly: number }>();
      for (const pt of activeGexSurface) {
        const cur = map.get(pt.strike) || { strike: pt.strike, nq_strike: pt.nq_strike, dte0: 0, weekly: 0, monthly: 0 };
        if (pt.dte_days <= 1) {
          z0 += pt.net_gex;
          cur.dte0 += pt.net_gex;
        } else if (pt.dte_days <= 8) {
          wk += pt.net_gex;
          cur.weekly += pt.net_gex;
        } else {
          mo += pt.net_gex;
          cur.monthly += pt.net_gex;
        }
        map.set(pt.strike, cur);
      }
      zeroDteGex = z0;
      weeklyGex = wk;
      monthlyGex = mo;
      byExpiry = [...map.values()].map((s) => ({
        strike: s.strike,
        nq_strike: s.nq_strike,
        dte0_gex: Number(s.dte0.toFixed(2)),
        weekly_gex: Number(s.weekly.toFixed(2)),
        monthly_gex: Number(s.monthly.toFixed(2)),
        total_gex: Number((s.dte0 + s.weekly + s.monthly).toFixed(2)),
      }));
    } else if (isCustomFeedOrReplay) {
      zeroDteGex = null;
      weeklyGex = null;
      monthlyGex = null;
      byExpiry = [];
    }

    return { vannaNet, charmNet, speedNet, zeroDteGex, weeklyGex, monthlyGex, byExpiry };
  }, [activeGexRows, activeGexSurface, isCustomFeedOrReplay, gp]);

  const pressure = gp?.dealer_hedging_pressure ?? 0;
  const pressureClamped = Math.max(-100, Math.min(100, pressure));
  const pressurePct = ((pressureClamped + 100) / 200) * 100;

  const expiryStack = useMemo(() => {
    const raw = derivedGreeks.byExpiry;
    if (!raw.length) return [];
    const sorted = [...raw].sort((a, b) => Math.abs(a.nq_strike - activeMappedSpot) - Math.abs(b.nq_strike - activeMappedSpot));
    return sorted.slice(0, 18).sort((a, b) => b.nq_strike - a.nq_strike);
  }, [derivedGreeks.byExpiry, activeMappedSpot]);

  const maxStackTotal = useMemo(() => {
    let m = 1;
    for (const r of expiryStack) {
      m = Math.max(m, Math.abs(r.dte0_gex), Math.abs(r.weekly_gex), Math.abs(r.monthly_gex), Math.abs(r.total_gex));
    }
    return m;
  }, [expiryStack]);

  const strikeGreeksRows = useMemo(() => {
    if (!activeGexRows.length) return [];
    const sorted =
      activeMappedSpot > 0
        ? [...activeGexRows].sort((a, b) => Math.abs(a.nq_strike - activeMappedSpot) - Math.abs(b.nq_strike - activeMappedSpot))
        : [...activeGexRows];
    return sorted.slice(0, 18).sort((a, b) => b.nq_strike - a.nq_strike);
  }, [activeGexRows, activeMappedSpot]);

  const pinnedSet = useMemo(() => new Set(pinnedStrikes.map((s) => Math.round(s * 100))), [pinnedStrikes]);

  return (
    <div className="space-y-4">
      {historicalGexReplay && (
        <div className="border border-purple-500/40 bg-purple-500/10 rounded px-4 py-2 text-xs flex flex-wrap items-center justify-between gap-3">
          <span className="font-mono text-purple-300">
            HISTORICAL REPLAY ·{' '}
            {formatZoneStamp(Date.parse(historicalGexReplay.resolved_iso) || historicalGexReplay.requested_ts, timezone)} ·{' '}
            {historicalGexReplay.source_label}
          </span>
          <button
            type="button"
            onClick={() => setHistoricalGexReplay(null)}
            className="px-2.5 py-1 rounded bg-purple-600 hover:bg-purple-500 text-white text-[11px] font-medium"
          >
            Back to Live Greeks
          </button>
        </div>
      )}

      {/* Top Greeks KPI Strip + Dealer Hedging Pressure Gauge (#33, #34) */}
      <section className="dc-panel p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Activity className="w-4 h-4 text-sky-400" />
            <div>
              <h2 className="text-sm font-semibold text-slate-100">
                Institutional Greeks &amp; Dealer Exposure Surface ({symbol})
              </h2>
              <p className="text-[11px] text-slate-400">
                Second-order dealer sensitivities (Vanna, Charm, Speed), multi-expiry Gamma matrix &amp; cross-proxy basis.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {!hasStrikeReplay && (
              <div className="flex items-center gap-0.5 p-0.5 dc-subpanel border border-[var(--dc-border)] rounded">
                {(
                  [
                    { id: 'static', label: 'Static OI' },
                    { id: 'delayed', label: '15m · 1s' },
                    { id: 'both', label: 'Both' },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => onGexFeedModeChange(opt.id)}
                    className={`px-2 py-1 text-[11px] font-mono rounded transition-colors ${
                      gexFeedMode === opt.id
                        ? 'bg-sky-600 text-white font-semibold'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            )}
            {!hasStrikeReplay && (
              <div className="flex items-center gap-0.5 p-0.5 dc-subpanel border border-[var(--dc-border)] rounded">
                {(
                  [
                    { id: 'all', label: 'All Exp' },
                    { id: '0dte', label: '0DTE' },
                    { id: 'weekly', label: 'Weekly' },
                  ] as const
                ).map((exp) => (
                  <button
                    key={exp.id}
                    type="button"
                    onClick={() => onGexExpiryChange(exp.id)}
                    className={`px-2 py-1 text-[11px] font-mono rounded transition-colors ${
                      gexExpiry === exp.id
                        ? 'bg-amber-500/20 text-amber-300 font-semibold'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {exp.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Second-Order Greeks Ribbon */}
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 border border-[var(--dc-border)] rounded overflow-hidden divide-y sm:divide-y-0 sm:divide-x divide-[var(--dc-border)] bg-[#0b0e14]">
          {[
            { label: 'Net Gamma (GEX)', val: fmtCompactMoney(activeNetGex), tone: (activeNetGex ?? 0) >= 0 ? 'text-emerald-400' : 'text-rose-400' },
            { label: 'Net Delta (DEX)', val: fmtCompactMoney(activeNetDex), tone: (activeNetDex ?? 0) >= 0 ? 'text-sky-400' : 'text-amber-400' },
            { label: 'Net Vanna', val: fmtCompactMoney(derivedGreeks.vannaNet), tone: (derivedGreeks.vannaNet ?? 0) >= 0 ? 'text-cyan-300' : 'text-rose-300' },
            { label: 'Net Charm / Day', val: fmtCompactMoney(derivedGreeks.charmNet), tone: (derivedGreeks.charmNet ?? 0) >= 0 ? 'text-violet-300' : 'text-orange-300' },
            { label: 'Net Speed', val: fmtCompactMoney(derivedGreeks.speedNet), tone: (derivedGreeks.speedNet ?? 0) >= 0 ? 'text-teal-300' : 'text-pink-300' },
            { label: '0DTE GEX', val: fmtCompactMoney(derivedGreeks.zeroDteGex), tone: (derivedGreeks.zeroDteGex ?? 0) >= 0 ? 'text-emerald-300' : 'text-rose-300' },
            { label: 'Weekly GEX', val: fmtCompactMoney(derivedGreeks.weeklyGex), tone: (derivedGreeks.weeklyGex ?? 0) >= 0 ? 'text-sky-300' : 'text-rose-300' },
            { label: 'Monthly GEX', val: fmtCompactMoney(derivedGreeks.monthlyGex), tone: (derivedGreeks.monthlyGex ?? 0) >= 0 ? 'text-indigo-300' : 'text-rose-300' },
          ].map((k) => (
            <div key={k.label} className="px-3 py-2.5 min-w-0">
              <div className="text-[10px] uppercase tracking-wider text-slate-500 truncate">{k.label}</div>
              <div className={`text-xs font-mono font-semibold tabular-nums mt-0.5 truncate ${k.tone}`}>{k.val}</div>
            </div>
          ))}
        </div>

        {/* Dealer Hedging Pressure Gauge (#33) & View Selector */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-center pt-1">
          <div className="lg:col-span-5 p-3 rounded border border-[var(--dc-border)] bg-[#0b0e14] space-y-1.5">
            <div className="flex items-center justify-between text-[11px] font-mono">
              <span className="text-slate-400">Dealer Hedging Pressure Gauge</span>
              <span
                className={`font-semibold ${
                  pressureClamped >= 15
                    ? 'text-emerald-400'
                    : pressureClamped <= -15
                      ? 'text-rose-400'
                      : 'text-amber-300'
                }`}
              >
                {pressureClamped >= 0 ? '+' : ''}
                {pressureClamped.toFixed(1)} · {gp?.dealer_hedging_regime || 'Balanced Regime'}
              </span>
            </div>
            <div className="relative h-2.5 rounded bg-[#141a25] overflow-hidden border border-[#1e2736]">
              <div
                className="absolute inset-y-0 left-0 bg-gradient-to-r from-rose-500 via-amber-400 to-emerald-500 opacity-30 w-full"
              />
              <div
                className="absolute top-0 bottom-0 w-1.5 bg-white shadow"
                style={{ left: `calc(${pressurePct.toFixed(1)}% - 3px)` }}
              />
            </div>
            <div className="flex justify-between text-[10px] font-mono text-slate-500">
              <span>-100 Short-Gamma Chase</span>
              <span>0 Neutral</span>
              <span>+100 Mean-Reverting Pin</span>
            </div>
          </div>

          <div className="lg:col-span-7 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {[
                { label: 'Multi-Expiry Matrix', active: showGammaMatrix, toggle: () => setShowGammaMatrix((v) => !v) },
                { label: '3D GEX Heatmap', active: show3dHeatmap, toggle: () => setShow3dHeatmap((v) => !v) },
                { label: 'GEX · DEX Clouds', active: showGreekProfile, toggle: () => setShowGreekProfile((v) => !v) },
                { label: 'Cross-Proxy Basis', active: showBasisTracker, toggle: () => setShowBasisTracker((v) => !v) },
                { label: 'Wall Migration', active: showMigration, toggle: () => setShowMigration((v) => !v) },
                { label: 'Historical GEX', active: showHistGex, toggle: () => setShowHistGex((v) => !v) },
                { label: 'VIX Corr', active: showVixCorr, toggle: () => setShowVixCorr((v) => !v) },
                { label: 'Options Chain', active: showChain, toggle: () => setShowChain((v) => !v) },
              ].map((m) => (
                <button
                  key={m.label}
                  type="button"
                  onClick={m.toggle}
                  className={`px-2.5 py-1 rounded border text-[11px] font-mono transition-colors ${
                    m.active
                      ? 'border-sky-500/60 bg-sky-500/15 text-sky-300'
                      : 'border-[var(--dc-border)] bg-[#0b0e14] text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>
            {pinnedStrikes.length > 0 && (
              <button
                type="button"
                onClick={onClearPinnedStrikes}
                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-amber-500/40 bg-amber-500/10 text-amber-300 text-[11px] font-mono hover:bg-amber-500/20"
              >
                <PinOff className="w-3 h-3" />
                <span>Clear {pinnedStrikes.length} Pinned</span>
              </button>
            )}
          </div>
        </div>
      </section>

      {/* #40 Multi-Expiry Net Gamma Matrix (Click-to-Pin Strikes) & #34 0DTE/Weekly/Monthly Stack */}
      {showGammaMatrix && (
        <section className="grid grid-cols-1 xl:grid-cols-12 gap-4">
          <div className="xl:col-span-7 dc-panel p-4 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-100">
                  Multi-Expiry Gamma Matrix (Click Strike to Pin on Chart)
                </h3>
                <p className="text-[11px] text-slate-400">
                  0DTE, Weekly, and Monthly net GEX per strike near spot {fmtPrice(activeMappedSpot)}. Pinned strikes plot directly on Real-Time &amp; Multi-Screen charts.
                </p>
              </div>
              <span className="text-[11px] font-mono text-amber-300">
                {pinnedStrikes.length} pinned
              </span>
            </div>

            {expiryStack.length === 0 ? (
              <div className="py-8 text-center text-xs text-slate-500">
                Waiting for multi-expiry options chain breakdown...
              </div>
            ) : (
              <div className="overflow-x-auto max-h-80 overflow-y-auto border border-[var(--dc-border)] rounded">
                <table className="w-full text-[11px] font-mono tabular-nums text-left border-collapse">
                  <thead className="bg-[#121722] text-slate-400 border-b border-[var(--dc-border)] sticky top-0">
                    <tr>
                      <th className="py-1.5 px-2.5">Pin</th>
                      <th className="py-1.5 px-2.5 text-right">{symbol} Strike</th>
                      <th className="py-1.5 px-2.5 text-right">0DTE GEX</th>
                      <th className="py-1.5 px-2.5 text-right">Weekly GEX</th>
                      <th className="py-1.5 px-2.5 text-right">Monthly GEX</th>
                      <th className="py-1.5 px-2.5 text-right">Net Total</th>
                      <th className="py-1.5 px-2.5">Stack Profile</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1a2232]">
                    {expiryStack.map((row) => {
                      const isPinned = pinnedSet.has(Math.round(row.nq_strike * 100));
                      const isSpotNear =
                        activeMappedSpot > 0 && Math.abs(row.nq_strike - activeMappedSpot) <= Math.max(activeMappedSpot * 0.002, 5);
                      const d0W = (Math.abs(row.dte0_gex) / maxStackTotal) * 100;
                      const wkW = (Math.abs(row.weekly_gex) / maxStackTotal) * 100;
                      const moW = (Math.abs(row.monthly_gex) / maxStackTotal) * 100;
                      return (
                        <tr
                          key={row.nq_strike}
                          onClick={() => onTogglePinStrike(row.nq_strike)}
                          className={`cursor-pointer transition-colors ${
                            isPinned
                              ? 'bg-amber-500/15 hover:bg-amber-500/20'
                              : isSpotNear
                                ? 'bg-sky-500/10 hover:bg-sky-500/15'
                                : 'hover:bg-[#141a25]'
                          }`}
                        >
                          <td className="py-1.5 px-2.5">
                            <Pin className={`w-3.5 h-3.5 ${isPinned ? 'text-amber-300' : 'text-slate-600'}`} />
                          </td>
                          <td className="py-1.5 px-2.5 text-right font-semibold text-slate-100">
                            {fmtPrice(row.nq_strike)}
                          </td>
                          <td className={`py-1.5 px-2.5 text-right ${row.dte0_gex >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                            {fmtCompactMoney(row.dte0_gex)}
                          </td>
                          <td className={`py-1.5 px-2.5 text-right ${row.weekly_gex >= 0 ? 'text-sky-400' : 'text-rose-400'}`}>
                            {fmtCompactMoney(row.weekly_gex)}
                          </td>
                          <td className={`py-1.5 px-2.5 text-right ${row.monthly_gex >= 0 ? 'text-indigo-400' : 'text-rose-400'}`}>
                            {fmtCompactMoney(row.monthly_gex)}
                          </td>
                          <td className={`py-1.5 px-2.5 text-right font-semibold ${row.total_gex >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>
                            {fmtCompactMoney(row.total_gex)}
                          </td>
                          <td className="py-1.5 px-2.5 w-28">
                            <div className="flex flex-col gap-0.5">
                              <div className="h-1 bg-emerald-400/80 rounded-r" style={{ width: `${Math.min(100, d0W)}%` }} />
                              <div className="h-1 bg-sky-400/80 rounded-r" style={{ width: `${Math.min(100, wkW)}%` }} />
                              <div className="h-1 bg-indigo-400/80 rounded-r" style={{ width: `${Math.min(100, moW)}%` }} />
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* #33 Per-Strike Vanna / Charm / Speed / Delta Sensitivity Table */}
          <div className="xl:col-span-5 dc-panel p-4 space-y-2.5">
            <div>
              <h3 className="text-sm font-semibold text-slate-100">Per-Strike Higher-Order Greeks</h3>
              <p className="text-[11px] text-slate-400">
                Vanna (IV sensitivity), Charm (time-decay delta bleed), Speed (dGamma/dSpot), and Net DEX near spot.
              </p>
            </div>
            {strikeGreeksRows.length === 0 ? (
              <div className="py-8 text-center text-xs text-slate-500">Waiting for strike Greeks rows...</div>
            ) : (
              <div className="overflow-x-auto max-h-80 overflow-y-auto border border-[var(--dc-border)] rounded">
                <table className="w-full text-[11px] font-mono tabular-nums text-left border-collapse">
                  <thead className="bg-[#121722] text-slate-400 border-b border-[var(--dc-border)] sticky top-0">
                    <tr>
                      <th className="py-1.5 px-2.5 text-right">Strike</th>
                      <th className="py-1.5 px-2.5 text-right">DEX</th>
                      <th className="py-1.5 px-2.5 text-right">Vanna</th>
                      <th className="py-1.5 px-2.5 text-right">Charm</th>
                      <th className="py-1.5 px-2.5 text-right">Speed</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1a2232]">
                    {strikeGreeksRows.map((r) => (
                      <tr
                        key={r.nq_strike}
                        onClick={() => onTogglePinStrike(r.nq_strike)}
                        className="cursor-pointer hover:bg-[#141a25]"
                      >
                        <td className="py-1.5 px-2.5 text-right font-semibold text-slate-100">{fmtPrice(r.nq_strike)}</td>
                        <td className={`py-1.5 px-2.5 text-right ${r.dex >= 0 ? 'text-sky-400' : 'text-amber-400'}`}>
                          {fmtCompactMoney(r.dex)}
                        </td>
                        <td className={`py-1.5 px-2.5 text-right ${(r.vanna ?? 0) >= 0 ? 'text-cyan-300' : 'text-rose-300'}`}>
                          {fmtCompactMoney(r.vanna ?? 0)}
                        </td>
                        <td className={`py-1.5 px-2.5 text-right ${(r.charm ?? 0) >= 0 ? 'text-violet-300' : 'text-orange-300'}`}>
                          {fmtCompactMoney(r.charm ?? 0)}
                        </td>
                        <td className={`py-1.5 px-2.5 text-right ${(r.speed ?? 0) >= 0 ? 'text-teal-300' : 'text-pink-300'}`}>
                          {fmtCompactMoney(r.speed ?? 0)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      )}

      {/* #41 Cross-Proxy Basis Tracker */}
      {showBasisTracker && (
        <CrossProxyBasisChart
          symbol={symbol}
          proxyLabel={snapshot?.dealer_exposure?.underlying || 'Proxy'}
          liveRatio={snapshot?.basis?.ratio}
          liveBasisPts={snapshot?.basis?.basis}
          liveSeries={gp?.cross_basis_series || []}
          timezone={timezone}
        />
      )}

      {show3dHeatmap && (
        <GexHeatmap3D
          surface={activeGexSurface}
          nqSpot={activeMappedSpot}
          callWallNq={activeCallWall}
          putWallNq={activePutWall}
          gammaFlipNq={activeFlip}
          symbolLabel={hasStrikeReplay ? `${symbol} (REPLAY)` : symbol}
          marketSymbol={symbol}
          priceTrail={hasStrikeReplay ? undefined : snapshot?.price_trail}
          netGex={activeNetGex}
          netDex={activeNetDex}
          vixSpot={snapshot?.volatility?.vix ?? null}
          feedModeBadge={activeFeedBadge}
          feedReason={hasStrikeReplay ? historicalGexReplay?.source_label : correlatedGex.reasonSummary}
        />
      )}

      {showGreekProfile && (
        <GexProfileChart
          rows={activeGexRows}
          surface={activeGexSurface}
          nqSpot={activeMappedSpot}
          callWallNq={activeCallWall}
          putWallNq={activePutWall}
          gammaFlipNq={activeFlip}
          chain={hasStrikeReplay ? [] : snapshot?.chain_sample || []}
          underlyingSpot={hasStrikeReplay ? activeMappedSpot : underlyingSpot}
          symbolLabel={hasStrikeReplay ? `${symbol} (REPLAY)` : symbol}
          feedModeBadge={activeFeedBadge}
          delayedData={
            hasStrikeReplay
              ? undefined
              : {
                  rows: delayedView.gexLevelsTop,
                  surface: delayedView.gexSurface,
                  callWallNq: delayedView.callWallNq,
                  putWallNq: delayedView.putWallNq,
                  gammaFlipNq: delayedView.gammaFlipNq,
                }
          }
          staticData={
            hasStrikeReplay
              ? undefined
              : {
                  rows: staticView.gexLevelsTop,
                  surface: staticView.gexSurface,
                  callWallNq: staticView.callWallNq,
                  putWallNq: staticView.putWallNq,
                  gammaFlipNq: staticView.gammaFlipNq,
                }
          }
          cloudPrefs={cloudPrefs}
          onCloudPrefsChange={onCloudPrefsChange}
        />
      )}

      {showMigration && <GexMigrationTracker symbol={symbol} timezone={timezone} />}

      {showHistGex && (
        <HistoricalGexPanel
          symbol={symbol}
          activeReplay={historicalGexReplay}
          onSelectReplay={setHistoricalGexReplay}
          timezone={timezone}
        />
      )}

      {showVixCorr && (
        <VixCorrelationChart
          symbol={symbol}
          liveAssetPrice={mappedSpot}
          liveVix={snapshot?.volatility.vix || 0}
          liveAssetIvPct={snapshot?.volatility.vxn_proxy || 0}
        />
      )}

      {showChain && (
        <OptionsChainMatrix
          chain={snapshot?.chain_sample || []}
          underlying={snapshot?.dealer_exposure.underlying || 'QQQ'}
          symbolLabel={symbol}
          underlyingSpot={underlyingSpot}
          mappedSpot={mappedSpot}
          ratio={snapshot?.basis.ratio || 1}
          basis={snapshot?.basis.basis || 0}
        />
      )}
    </div>
  );
}
