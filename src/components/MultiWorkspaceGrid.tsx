import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
const EMPTY_ARR: never[] = [];
import {
  ArrowLeft,
  ArrowRight,
  GripVertical,
  LayoutGrid,
  Maximize2,
  Minimize2,
  Plus,
  RotateCcw,
  X,
} from 'lucide-react';
import { MARKET_CATALOG } from '../lib/marketCatalog';
import { mergeCandleSeries } from '../lib/orderflowStorage';
import type { ChartTimezone, OrderflowCandle, OrderflowTimeframe, PublicSnapshot } from '../lib/quantMath';
import { formatClock, getTimezoneSuffix } from './chart/chartTimeAndSession';
import { GexProfileChart } from './GexProfileChart';
import {
  OrderflowFootprintChart,
  type CandleColorway,
  type ChartDrawing,
  type FixedVpRange,
} from './OrderflowFootprintChart';
import { VerticalDomLadder } from './VerticalDomLadder';
import { guardedFetch } from '../lib/fetchGuard';

export type PaneModuleId = 'superchart' | 'dom' | 'gex_dex' | 'tape';
export type GridLayoutPreset = 'auto' | '1x1' | '2x1' | '1x2' | '2x2' | '3x2';
export type PaneHeightPreset = 'compact' | 'standard' | 'tall';
export type WorkspaceSyncGroup = 'none' | 'A' | 'B';

export interface WorkspacePaneConfig {
  id: string;
  symbol: string;
  module: PaneModuleId;
  timeframe: OrderflowTimeframe;
  bucketStep: number;
  colorway: CandleColorway;
  colSpan: 1 | 2 | 3;
  syncGroup?: WorkspaceSyncGroup;
  showFootprint?: boolean;
}

interface WorkspaceStatePersisted {
  version: 1;
  layout: GridLayoutPreset;
  heightPreset: PaneHeightPreset;
  panes: WorkspacePaneConfig[];
}

interface PaneSeriesState {
  candles: OrderflowCandle[];
  historyBarsCount: number;
  liveTicksCount: number;
  historySource: string;
  unavailableReason: string;
  lastUpdatedMs: number;
  isLoadingOlder: boolean;
  endTs: number | null;
}

export interface SavedWorkspaceTemplate {
  id: string;
  name: string;
  layout: GridLayoutPreset;
  heightPreset: PaneHeightPreset;
  panes: WorkspacePaneConfig[];
}

export interface MultiWorkspaceGridProps {
  autoRefresh: boolean;
  defaultSymbol?: string;
  timezone?: ChartTimezone;
  onTimezoneChange?: (tz: ChartTimezone) => void;
  cloudTemplates?: SavedWorkspaceTemplate[];
  onSaveCloudTemplate?: (tpl: SavedWorkspaceTemplate) => void;
  onDeleteCloudTemplate?: (id: string) => void;
  pinnedGammaStrikesBySym?: Record<string, number[]>;
  cloudDrawingsBySym?: Record<string, ChartDrawing[]>;
  cloudFixedVpBySym?: Record<string, FixedVpRange | null>;
  onCloudChartStateChange?: (symbol: string, drawings: ChartDrawing[], fixedVp: FixedVpRange | null) => void;
  cloudPrefs?: Record<string, unknown>;
  onCloudPrefsChange?: (prefs: Record<string, unknown>) => void;
}

const STORAGE_KEY = 'deepgex_multi_workspace_v1';
const TEMPLATES_STORAGE_KEY = 'deepgex_multi_templates_v1';
const MAX_PANES = 6;

function loadSavedTemplates(): SavedWorkspaceTemplate[] {
  try {
    const raw = localStorage.getItem(TEMPLATES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

const PANE_TIMEFRAMES: OrderflowTimeframe[] = ['1s', '5s', '15s', '30s', '1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w', '1M'];

const COLORWAY_OPTIONS: Array<{ id: CandleColorway; label: string }> = [
  { id: 'red_green', label: 'Green / Red' },
  { id: 'purple_white', label: 'Purple / White' },
  { id: 'white_black', label: 'White / Black' },
  { id: 'white_gold', label: 'Gold / White' },
  { id: 'emerald_coral', label: 'Emerald / Coral' },
  { id: 'cyan_magenta', label: 'Cyan / Magenta' },
];

const MODULE_OPTIONS: Array<{ id: PaneModuleId; label: string }> = [
  { id: 'superchart', label: 'Superchart' },
  { id: 'dom', label: 'Vertical DOM' },
  { id: 'gex_dex', label: 'GEX & DEX' },
  { id: 'tape', label: 'Time & Sales' },
];

const DEFAULT_PANES: WorkspacePaneConfig[] = [
  { id: 'pane-1', symbol: 'NQ', module: 'superchart', timeframe: '1m', bucketStep: 0, colorway: 'red_green', colSpan: 1 },
  { id: 'pane-2', symbol: 'ES', module: 'superchart', timeframe: '5m', bucketStep: 0, colorway: 'red_green', colSpan: 1 },
  { id: 'pane-3', symbol: 'NQ', module: 'dom', timeframe: '1m', bucketStep: 0, colorway: 'red_green', colSpan: 1 },
  { id: 'pane-4', symbol: 'NQ', module: 'gex_dex', timeframe: '1m', bucketStep: 0, colorway: 'red_green', colSpan: 1 },
];

function fmtDynamicPrice(px: number | null | undefined): string {
  if (px === null || px === undefined || !Number.isFinite(px) || px === 0) return '—';
  const digits = Math.abs(px) >= 1000 ? 2 : Math.abs(px) >= 10 ? 2 : 3;
  return px.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function fmtCompactMillions(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  const m = val / 1_000_000;
  return `${m >= 0 ? '+' : ''}${m.toFixed(1)}M`;
}

function stabilizeWorkspaceSnapshot(_prevSnap: PublicSnapshot | undefined, nextSnap: PublicSnapshot): PublicSnapshot {
  return nextSnap;
}

function loadPersistedWorkspace(defaultSymbol?: string): WorkspaceStatePersisted {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<WorkspaceStatePersisted>;
      if (Array.isArray(parsed.panes) && parsed.panes.length >= 1) {
        const cleanPanes: WorkspacePaneConfig[] = parsed.panes.slice(0, MAX_PANES).map((p, i) => ({
          id: String(p.id || `pane-${i + 1}`),
          symbol: MARKET_CATALOG.some((m) => m.id === p.symbol) ? p.symbol : 'NQ',
          module: MODULE_OPTIONS.some((m) => m.id === p.module) ? p.module : 'superchart',
          timeframe: PANE_TIMEFRAMES.includes(p.timeframe as OrderflowTimeframe) ? p.timeframe : '1m',
          bucketStep: Number.isFinite(Number(p.bucketStep)) ? Number(p.bucketStep) : 0,
          colorway: COLORWAY_OPTIONS.some((c) => c.id === p.colorway) ? p.colorway : 'red_green',
          colSpan: p.colSpan === 2 || p.colSpan === 3 ? p.colSpan : 1,
          syncGroup: p.syncGroup === 'A' || p.syncGroup === 'B' ? p.syncGroup : 'none',
          showFootprint: typeof p.showFootprint === 'boolean' ? p.showFootprint : true,
        }));
        return {
          version: 1,
          layout:
            parsed.layout === '1x1' ||
            parsed.layout === '2x1' ||
            parsed.layout === '1x2' ||
            parsed.layout === '2x2' ||
            parsed.layout === '3x2'
              ? parsed.layout
              : 'auto',
          heightPreset:
            parsed.heightPreset === 'compact' || parsed.heightPreset === 'tall' ? parsed.heightPreset : 'standard',
          panes: cleanPanes,
        };
      }
    }
  } catch {
    // fallback to default
  }
  const initialSym = defaultSymbol && MARKET_CATALOG.some((m) => m.id === defaultSymbol) ? defaultSymbol : 'NQ';
  return {
    version: 1,
    layout: '2x2',
    heightPreset: 'standard',
    panes: DEFAULT_PANES.map((p, idx) => (idx === 0 ? { ...p, symbol: initialSym } : p)),
  };
}

export function MultiWorkspaceGrid({
  autoRefresh,
  defaultSymbol = 'NQ',
  timezone = 'ET',
  onTimezoneChange,
  cloudTemplates,
  onSaveCloudTemplate,
  onDeleteCloudTemplate,
  pinnedGammaStrikesBySym,
  cloudDrawingsBySym,
  cloudFixedVpBySym,
  onCloudChartStateChange,
  cloudPrefs,
  onCloudPrefsChange,
}: MultiWorkspaceGridProps) {
  const initial = useMemo(() => loadPersistedWorkspace(defaultSymbol), [defaultSymbol]);
  const [panes, setPanes] = useState<WorkspacePaneConfig[]>(initial.panes);
  const [layout, setLayout] = useState<GridLayoutPreset>(initial.layout);
  const [heightPreset, setHeightPreset] = useState<PaneHeightPreset>(initial.heightPreset);
  const [maximizedPaneId, setMaximizedPaneId] = useState<string | null>(null);
  const [draggedPaneId, setDraggedPaneId] = useState<string | null>(null);
  const [paneEndTsById, setPaneEndTsById] = useState<Record<string, number | null>>({});
  const [syncHoverByGroup, setSyncHoverByGroup] = useState<Record<'A' | 'B', number | null>>({
    A: null,
    B: null,
  });
  const [syncHoverPriceByGroup, setSyncHoverPriceByGroup] = useState<Record<'A' | 'B', number | null>>({
    A: null,
    B: null,
  });
  const [savedTemplates, setSavedTemplates] = useState<SavedWorkspaceTemplate[]>(() => loadSavedTemplates());
  const [templateName, setTemplateName] = useState<string>('');
  const [paneCandleLimitById, setPaneCandleLimitById] = useState<Record<string, number>>({});
  const [tapeFilterByPane, setTapeFilterByPane] = useState<
    Record<string, { side: 'ALL' | 'BUY' | 'SELL'; minSize: number }>
  >({});
  const [defaultShowFootprint] = useState<boolean>(() => {
    try {
      const v = localStorage.getItem('deepgex_show_footprint_v1');
      return v === null ? true : v === 'true';
    } catch {
      return true;
    }
  });
  const [selectedCrossPrice, setSelectedCrossPrice] = useState<Record<'A' | 'B', number | null>>({
    A: null,
    B: null,
  });

  const [snapshotsBySymbol, setSnapshotsBySymbol] = useState<Record<string, PublicSnapshot>>({});
  const [seriesByKey, setSeriesByKey] = useState<Record<string, PaneSeriesState>>({});

  const snapshotsRef = useRef<Record<string, PublicSnapshot>>(snapshotsBySymbol);
  snapshotsRef.current = snapshotsBySymbol;
  const seriesRef = useRef<Record<string, PaneSeriesState>>(seriesByKey);
  seriesRef.current = seriesByKey;
  const panesRef = useRef<WorkspacePaneConfig[]>(panes);
  panesRef.current = panes;

  const snapInFlightRef = useRef<Record<string, boolean>>({});
  const candlesInFlightRef = useRef<Record<string, boolean>>({});
  const deepLoadedKeysRef = useRef<Record<string, boolean>>({});

  // Persist workspace layout & panes
  useEffect(() => {
    try {
      const payload: WorkspaceStatePersisted = {
        version: 1,
        layout,
        heightPreset,
        panes,
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // ignore storage quota errors
    }
  }, [panes, layout, heightPreset]);

  // Hydrate saved templates from Firestore cloud sync
  useEffect(() => {
    if (!cloudTemplates || cloudTemplates.length === 0) return;
    setSavedTemplates((prev) => {
      const map = new Map(prev.map((t) => [t.id, t]));
      for (const ct of cloudTemplates) {
        map.set(ct.id, ct);
      }
      const next = Array.from(map.values());
      try {
        localStorage.setItem(TEMPLATES_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, [cloudTemplates]);

  const seriesKeyForPane = useCallback((p: WorkspacePaneConfig, endTsVal?: number | null) => {
    const eTs = endTsVal !== undefined ? endTsVal : null;
    return `${p.symbol}|${p.timeframe}|${p.bucketStep}|${eTs ?? 'live'}`;
  }, []);

  const visiblePanes = useMemo(() => {
    if (maximizedPaneId) {
      const found = panes.find((p) => p.id === maximizedPaneId);
      if (found) return [found];
    }
    return panes;
  }, [panes, maximizedPaneId]);

  const activeSymbols = useMemo(() => {
    return Array.from(new Set(visiblePanes.map((p) => p.symbol)));
  }, [visiblePanes]);

  const activeCandleTargets = useMemo(() => {
    const map = new Map<string, { symbol: string; timeframe: OrderflowTimeframe; bucketStep: number; endTs: number | null }>();
    for (const p of visiblePanes) {
      if (p.module !== 'superchart') continue;
      const paneEndTs = paneEndTsById[p.id] ?? null;
      const key = seriesKeyForPane(p, paneEndTs);
      if (!map.has(key)) {
        map.set(key, { symbol: p.symbol, timeframe: p.timeframe, bucketStep: p.bucketStep, endTs: paneEndTs });
      }
    }
    return Array.from(map.entries());
  }, [visiblePanes, paneEndTsById, seriesKeyForPane]);

  const fetchSymbolSnapshot = useCallback(async (sym: string) => {
    if (snapInFlightRef.current[sym]) return;
    snapInFlightRef.current[sym] = true;
    try {
      const res = await guardedFetch(`/api/live-public-snapshot?symbol=${encodeURIComponent(sym)}&lite=1`);
      if (!res || !res.ok) return;
      const data: PublicSnapshot = await res.json();
      setSnapshotsBySymbol((prev) => ({
        ...prev,
        [sym]: stabilizeWorkspaceSnapshot(prev[sym], data),
      }));
    } catch {
      // keep last known snapshot
    } finally {
      snapInFlightRef.current[sym] = false;
    }
  }, []);

  const fetchSeriesCandles = useCallback(
    async (
      key: string,
      symbol: string,
      timeframe: OrderflowTimeframe,
      bucketStep: number,
      endTs: number | null,
      forceDeep: boolean = false,
    ) => {
      if (candlesInFlightRef.current[key]) return;
      candlesInFlightRef.current[key] = true;
      try {
        const isDeep = forceDeep || !deepLoadedKeysRef.current[key];
        const limit = isDeep ? 160 : 24;
        const params = new URLSearchParams({
          symbol,
          timeframe,
          limit: String(limit),
        });
        if (bucketStep > 0) params.set('bucket', String(bucketStep));
        if (endTs && endTs > 0) params.set('endTs', String(endTs));

        const res = await guardedFetch(`/api/orderflow/candles?${params.toString()}`);
        if (!res || !res.ok) return;
        const data = await res.json();
        const incoming: OrderflowCandle[] = Array.isArray(data.candles) ? data.candles : [];
        deepLoadedKeysRef.current[key] = true;

        setSeriesByKey((prev) => {
          const existing = prev[key];
          const merged =
            existing && existing.candles.length > 0 && !forceDeep
              ? mergeCandleSeries(existing.candles, incoming, 3500, timeframe)
              : incoming;
          return {
            ...prev,
            [key]: {
              candles: merged,
              historyBarsCount: Number(data.history_bars_count ?? merged.length),
              liveTicksCount: Number(data.live_ticks_count ?? existing?.liveTicksCount ?? 0),
              historySource: String(data.history_source ?? existing?.historySource ?? ''),
              unavailableReason: String(data.unavailable_reason ?? ''),
              lastUpdatedMs: Date.now(),
              isLoadingOlder: existing?.isLoadingOlder ?? false,
              endTs: existing?.endTs ?? endTs,
            },
          };
        });
      } catch {
        // retain prior bars
      } finally {
        candlesInFlightRef.current[key] = false;
      }
    },
    [],
  );

  // Initial fetch on visible symbols / chart targets change (staggered to avoid burst 429s)
  useEffect(() => {
    const timers: number[] = [];
    activeSymbols.forEach((sym, idx) => {
      if (idx === 0) {
        void fetchSymbolSnapshot(sym);
      } else {
        timers.push(window.setTimeout(() => void fetchSymbolSnapshot(sym), idx * 200));
      }
    });
    return () => {
      for (const id of timers) window.clearTimeout(id);
    };
  }, [activeSymbols, fetchSymbolSnapshot]);

  useEffect(() => {
    const timers: number[] = [];
    activeCandleTargets.forEach(([key, target], idx) => {
      const run = () => {
        const hasCandles = (seriesRef.current[key]?.candles?.length || 0) > 0;
        void fetchSeriesCandles(key, target.symbol, target.timeframe, target.bucketStep, target.endTs, !hasCandles);
      };
      if (idx === 0) {
        run();
      } else {
        timers.push(window.setTimeout(run, idx * 200));
      }
    });
    return () => {
      for (const id of timers) window.clearTimeout(id);
    };
  }, [activeCandleTargets, fetchSeriesCandles]);

  // Periodic live sync across all active panes (12s interval + staggered 200ms dispatch to avoid proxy rate limits)
  useEffect(() => {
    if (!autoRefresh) return;
    let staggerTimers: number[] = [];
    const clearStagger = () => {
      for (const id of staggerTimers) window.clearTimeout(id);
      staggerTimers = [];
    };
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      clearStagger();
      let offsetIdx = 0;
      for (const sym of activeSymbols) {
        const delay = offsetIdx * 200;
        offsetIdx += 1;
        if (delay === 0) {
          void fetchSymbolSnapshot(sym);
        } else {
          staggerTimers.push(window.setTimeout(() => void fetchSymbolSnapshot(sym), delay));
        }
      }
      for (const [key, target] of activeCandleTargets) {
        if (target.endTs && target.endTs > 0) continue; // paused replay pane
        const delay = offsetIdx * 200;
        offsetIdx += 1;
        if (delay === 0) {
          void fetchSeriesCandles(key, target.symbol, target.timeframe, target.bucketStep, null, false);
        } else {
          staggerTimers.push(
            window.setTimeout(
              () => void fetchSeriesCandles(key, target.symbol, target.timeframe, target.bucketStep, null, false),
              delay,
            ),
          );
        }
      }
    }, 12_000);
    return () => {
      window.clearInterval(timer);
      clearStagger();
    };
  }, [autoRefresh, activeSymbols, activeCandleTargets, fetchSymbolSnapshot, fetchSeriesCandles]);

  const handleNeedOlderHistory = useCallback(
    async (pane: WorkspacePaneConfig, oldestTs: number, paneEndTs: number | null) => {
      const key = seriesKeyForPane(pane, paneEndTs);
      if (candlesInFlightRef.current[key]) return;
      candlesInFlightRef.current[key] = true;
      setSeriesByKey((prev) => ({
        ...prev,
        [key]: {
          ...(prev[key] || {
            candles: [],
            historyBarsCount: 0,
            liveTicksCount: 0,
            historySource: '',
            unavailableReason: '',
            lastUpdatedMs: Date.now(),
            endTs: paneEndTs,
          }),
          isLoadingOlder: true,
        },
      }));

      try {
        const params = new URLSearchParams({
          symbol: pane.symbol,
          timeframe: pane.timeframe,
          limit: '450',
          endTs: String(Math.max(1, oldestTs - 1)),
        });
        if (pane.bucketStep > 0) params.set('bucket', String(pane.bucketStep));
        const res = await fetch(`/api/orderflow/candles?${params.toString()}`);
        if (!res.ok) return;
        const data = await res.json();
        const older: OrderflowCandle[] = Array.isArray(data.candles) ? data.candles : [];
        if (older.length > 0) {
          setSeriesByKey((prev) => {
            const cur = prev[key];
            if (!cur) return prev;
            return {
              ...prev,
              [key]: {
                ...cur,
                candles: mergeCandleSeries(older, cur.candles, 5000, pane.timeframe),
                isLoadingOlder: false,
                lastUpdatedMs: Date.now(),
              },
            };
          });
        }
      } finally {
        candlesInFlightRef.current[key] = false;
        setSeriesByKey((prev) =>
          prev[key] ? { ...prev, [key]: { ...prev[key], isLoadingOlder: false } } : prev,
        );
      }
    },
    [seriesKeyForPane],
  );

  const handleAddPane = () => {
    if (panes.length >= MAX_PANES) return;
    const usedSymbols = new Set(panes.map((p) => p.symbol));
    const nextSymbol = MARKET_CATALOG.find((m) => !usedSymbols.has(m.id))?.id || panes[0]?.symbol || 'NQ';
    const nextId = `pane-${Date.now().toString(36)}`;
    setPanes((prev) => [
      ...prev,
      {
        id: nextId,
        symbol: nextSymbol,
        module: 'superchart',
        timeframe: '5m',
        bucketStep: 0,
        colorway: 'red_green',
        colSpan: 1,
        syncGroup: 'none',
      },
    ]);
  };

  const handleUpdatePane = (id: string, patch: Partial<WorkspacePaneConfig>) => {
    if (patch.symbol !== undefined || patch.timeframe !== undefined) {
      setPaneEndTsById((prev) => {
        if (!(id in prev) || prev[id] === null) return prev;
        return { ...prev, [id]: null };
      });
    }
    setPanes((prev) => {
      const target = prev.find((p) => p.id === id);
      const group = target?.syncGroup;
      const syncSym = patch.symbol && (group === 'A' || group === 'B') ? group : null;
      return prev.map((p) => {
        if (p.id === id) return { ...p, ...patch };
        if (syncSym && p.syncGroup === syncSym && patch.symbol) {
          return { ...p, symbol: patch.symbol, bucketStep: 0 };
        }
        return p;
      });
    });
  };

  const handleRemovePane = (id: string) => {
    if (panes.length <= 1) return;
    if (maximizedPaneId === id) setMaximizedPaneId(null);
    setPanes((prev) => prev.filter((p) => p.id !== id));
  };

  const handleMovePane = (id: string, dir: -1 | 1) => {
    setPanes((prev) => {
      const idx = prev.findIndex((p) => p.id === id);
      if (idx < 0) return prev;
      const targetIdx = idx + dir;
      if (targetIdx < 0 || targetIdx >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(idx, 1);
      copy.splice(targetIdx, 0, item);
      return copy;
    });
  };

  const handleDropReorder = (targetId: string) => {
    if (!draggedPaneId || draggedPaneId === targetId) {
      setDraggedPaneId(null);
      return;
    }
    setPanes((prev) => {
      const fromIdx = prev.findIndex((p) => p.id === draggedPaneId);
      const toIdx = prev.findIndex((p) => p.id === targetId);
      if (fromIdx < 0 || toIdx < 0) return prev;
      const copy = [...prev];
      const [moved] = copy.splice(fromIdx, 1);
      copy.splice(toIdx, 0, moved);
      return copy;
    });
    setDraggedPaneId(null);
  };

  const applyPreset = (preset: '2x2_pro' | '6_markets' | 'orderflow_trio') => {
    setMaximizedPaneId(null);
    if (preset === '2x2_pro') {
      setLayout('2x2');
      setHeightPreset('standard');
      setPanes(DEFAULT_PANES);
    } else if (preset === '6_markets') {
      setLayout('3x2');
      setHeightPreset('compact');
      setPanes([
        { id: 'm-nq', symbol: 'NQ', module: 'superchart', timeframe: '5m', bucketStep: 0, colorway: 'red_green', colSpan: 1 },
        { id: 'm-es', symbol: 'ES', module: 'superchart', timeframe: '5m', bucketStep: 0, colorway: 'red_green', colSpan: 1 },
        { id: 'm-btc', symbol: 'BTC', module: 'superchart', timeframe: '5m', bucketStep: 0, colorway: 'red_green', colSpan: 1 },
        { id: 'm-gc', symbol: 'GC', module: 'superchart', timeframe: '15m', bucketStep: 0, colorway: 'white_gold', colSpan: 1 },
        { id: 'm-nq-dom', symbol: 'NQ', module: 'dom', timeframe: '1m', bucketStep: 0, colorway: 'red_green', colSpan: 1 },
        { id: 'm-nq-gex', symbol: 'NQ', module: 'gex_dex', timeframe: '1m', bucketStep: 0, colorway: 'red_green', colSpan: 1 },
      ]);
    } else {
      setLayout('3x2');
      setHeightPreset('tall');
      setPanes([
        { id: 't-chart', symbol: 'NQ', module: 'superchart', timeframe: '1m', bucketStep: 0, colorway: 'red_green', colSpan: 2 },
        { id: 't-dom', symbol: 'NQ', module: 'dom', timeframe: '1m', bucketStep: 0, colorway: 'red_green', colSpan: 1 },
        { id: 't-tape', symbol: 'NQ', module: 'tape', timeframe: '1m', bucketStep: 0, colorway: 'red_green', colSpan: 2 },
        { id: 't-gex', symbol: 'NQ', module: 'gex_dex', timeframe: '1m', bucketStep: 0, colorway: 'red_green', colSpan: 1 },
      ]);
    }
  };

  const handleSaveTemplate = () => {
    const clean = templateName.trim() || `Desk ${savedTemplates.length + 1}`;
    const tpl: SavedWorkspaceTemplate = {
      id: `tpl-${Date.now().toString(36)}`,
      name: clean,
      layout,
      heightPreset,
      panes,
    };
    const next = [...savedTemplates, tpl];
    setSavedTemplates(next);
    setTemplateName('');
    try {
      localStorage.setItem(TEMPLATES_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
    onSaveCloudTemplate?.(tpl);
  };

  const handleLoadTemplate = (tpl: SavedWorkspaceTemplate) => {
    setMaximizedPaneId(null);
    setLayout(tpl.layout);
    setHeightPreset(tpl.heightPreset);
    setPanes(
      tpl.panes.map((p) => ({
        ...p,
        module: MODULE_OPTIONS.some((m) => m.id === p.module) ? p.module : 'superchart',
      })),
    );
  };

  const handleDeleteTemplate = (id: string) => {
    const next = savedTemplates.filter((t) => t.id !== id);
    setSavedTemplates(next);
    try {
      localStorage.setItem(TEMPLATES_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
    onDeleteCloudTemplate?.(id);
  };

  const gridColsClass = useMemo(() => {
    if (maximizedPaneId) return 'grid-cols-1';
    if (layout === '1x1' || layout === '1x2') return 'grid-cols-1';
    if (layout === '2x1') return 'grid-cols-1 lg:grid-cols-2';
    if (layout === '2x2') return 'grid-cols-1 lg:grid-cols-2';
    if (layout === '3x2') return 'grid-cols-1 md:grid-cols-2 xl:grid-cols-3';
    // auto
    if (panes.length <= 1) return 'grid-cols-1';
    if (panes.length === 2) return 'grid-cols-1 lg:grid-cols-2';
    if (panes.length <= 4) return 'grid-cols-1 lg:grid-cols-2';
    return 'grid-cols-1 md:grid-cols-2 xl:grid-cols-3';
  }, [layout, panes.length, maximizedPaneId]);

  const maxAllowedCols = useMemo(() => {
    if (maximizedPaneId || layout === '1x1' || layout === '1x2') return 1;
    if (layout === '2x1' || layout === '2x2') return 2;
    if (layout === '3x2') return 3;
    return panes.length <= 4 ? 2 : 3;
  }, [layout, panes.length, maximizedPaneId]);

  const canvasHeightPx = maximizedPaneId
    ? 640
    : heightPreset === 'compact'
      ? 380
      : heightPreset === 'tall'
        ? 560
        : 460;

  return (
    <div className="space-y-4">
      {/* Workspace Control Bar */}
      <section className="dc-panel px-4 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <LayoutGrid className="w-4 h-4 text-sky-400" />
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100 whitespace-nowrap">
              Multi-Screen Terminal
            </h2>
            <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
              {panes.length}/{MAX_PANES} screens
            </span>
            {(() => {
              const countA = panes.filter((p) => p.syncGroup === 'A').length;
              const countB = panes.filter((p) => p.syncGroup === 'B').length;
              return (
                <>
                  {countA > 0 && (
                    <span className="px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/40 text-amber-300 text-[10px] font-mono">
                      Sync A: {countA}
                    </span>
                  )}
                  {countB > 0 && (
                    <span className="px-1.5 py-0.5 rounded bg-cyan-500/15 border border-cyan-500/40 text-cyan-300 text-[10px] font-mono">
                      Sync B: {countB}
                    </span>
                  )}
                </>
              );
            })()}
          </div>

          <button
            type="button"
            onClick={handleAddPane}
            disabled={panes.length >= MAX_PANES}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded bg-sky-600 hover:bg-sky-500 disabled:opacity-45 text-white text-xs font-medium transition-colors whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add Screen</span>
          </button>

          {/* Grid Layout Selector */}
          <div className="flex items-center gap-1 p-0.5 dc-subpanel text-[11px] font-mono">
            {(['auto', '1x1', '2x1', '1x2', '2x2', '3x2'] as GridLayoutPreset[]).map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => setLayout(preset)}
                className={`px-2 py-1 rounded transition-colors whitespace-nowrap shrink-0 ${
                  layout === preset
                    ? 'bg-sky-600 text-white'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                {preset.toUpperCase()}
              </button>
            ))}
          </div>

          {/* Pane Height Selector */}
          <div className="flex items-center gap-1 p-0.5 dc-subpanel text-[11px] font-mono">
            {([
              { id: 'compact', label: 'Compact' },
              { id: 'standard', label: 'Std' },
              { id: 'tall', label: 'Tall' },
            ] as Array<{ id: PaneHeightPreset; label: string }>).map((hp) => (
              <button
                key={hp.id}
                type="button"
                onClick={() => setHeightPreset(hp.id)}
                className={`px-2 py-1 rounded transition-colors whitespace-nowrap shrink-0 ${
                  heightPreset === hp.id
                    ? 'bg-slate-700 text-white'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                {hp.label}
              </button>
            ))}
          </div>
        </div>

        {/* Templates & Reset */}
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <button
            type="button"
            onClick={() => applyPreset('2x2_pro')}
            className="px-2.5 py-1 rounded border border-[var(--dc-border)] dc-subpanel text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white whitespace-nowrap shrink-0"
          >
            2x2 Quant Desk
          </button>
          <button
            type="button"
            onClick={() => applyPreset('6_markets')}
            className="px-2.5 py-1 rounded border border-[var(--dc-border)] dc-subpanel text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white whitespace-nowrap shrink-0"
          >
            6-Market Radar
          </button>
          <button
            type="button"
            onClick={() => applyPreset('orderflow_trio')}
            className="px-2.5 py-1 rounded border border-[var(--dc-border)] dc-subpanel text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white whitespace-nowrap shrink-0"
          >
            Orderflow Desk
          </button>
          <button
            type="button"
            onClick={() => applyPreset('2x2_pro')}
            title="Reset workspace to default"
            className="inline-flex items-center gap-1 px-2 py-1 rounded border border-[var(--dc-border)] dc-subpanel text-slate-500 hover:text-slate-900 dark:hover:text-white whitespace-nowrap shrink-0"
          >
            <RotateCcw className="w-3 h-3" />
          </button>

          <div className="flex items-center gap-1 pl-2 border-l border-[var(--dc-border)]">
            <input
              type="text"
              value={templateName}
              onChange={(e) => setTemplateName(e.target.value)}
              placeholder="Save layout name..."
              className="w-28 px-2 py-1 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0b0e14] text-slate-800 dark:text-slate-200 text-[11px]"
            />
            <button
              type="button"
              onClick={handleSaveTemplate}
              className="px-2 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-medium whitespace-nowrap shrink-0"
            >
              Save
            </button>
          </div>
        </div>
      </section>

      {savedTemplates.length > 0 && (
        <div className="dc-panel px-4 py-2 flex flex-wrap items-center gap-2 text-xs">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            Saved Templates:
          </span>
          {savedTemplates.map((tpl) => (
            <div
              key={tpl.id}
              className="inline-flex items-center gap-1 rounded border border-[var(--dc-border)] dc-subpanel pl-2.5 pr-1 py-0.5 text-[11px]"
            >
              <button
                type="button"
                onClick={() => handleLoadTemplate(tpl)}
                className="text-slate-800 dark:text-slate-200 hover:text-sky-400 font-medium"
              >
                {tpl.name} ({tpl.panes.length}p · {tpl.layout})
              </button>
              <button
                type="button"
                onClick={() => handleDeleteTemplate(tpl.id)}
                title={`Delete template ${tpl.name}`}
                className="p-0.5 text-slate-400 hover:text-rose-400"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Customizable Up-to-6 Pane Grid */}
      <div className={`grid ${gridColsClass} gap-4 items-start`}>
        {visiblePanes.map((pane, idx) => {
          const snap = snapshotsBySymbol[pane.symbol];
          const spot = snap?.spots_by_symbol?.[pane.symbol]?.price || snap?.spots?.NQ?.price || 0;
          const callWall = snap?.dealer_exposure?.call_wall_nq ?? null;
          const putWall = snap?.dealer_exposure?.put_wall_nq ?? null;
          const gammaFlip = snap?.dealer_exposure?.gamma_flip_nq ?? null;
          const netGex = snap?.dealer_exposure?.net_gex ?? null;
          const netDex = snap?.dealer_exposure?.net_dex ?? null;
          const paneEndTs = paneEndTsById[pane.id] ?? null;
          const sKey = seriesKeyForPane(pane, paneEndTs);
          const series = seriesByKey[sKey];

          const effectiveSpan = maximizedPaneId ? 1 : Math.min(pane.colSpan, maxAllowedCols);
          const spanClass =
            effectiveSpan === 3
              ? 'xl:col-span-3 md:col-span-2'
              : effectiveSpan === 2
                ? 'lg:col-span-2'
                : 'col-span-1';

          const isMax = maximizedPaneId === pane.id;

          return (
            <section
              key={pane.id}
              draggable={!isMax}
              onDragStart={() => setDraggedPaneId(pane.id)}
              onDragOver={(e) => {
                if (draggedPaneId && draggedPaneId !== pane.id) e.preventDefault();
              }}
              onDrop={() => handleDropReorder(pane.id)}
              onDragEnd={() => setDraggedPaneId(null)}
              className={`dc-panel overflow-hidden flex flex-col min-w-0 ${spanClass} ${
                draggedPaneId === pane.id ? 'opacity-65 ring-1 ring-sky-500' : ''
              }`}
            >
              {/* Per-Pane Customizable Toolbar */}
              <div className="px-2.5 py-2 border-b border-[var(--dc-border)] bg-slate-100/70 dark:bg-[#10141c] flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                  <span
                    className="cursor-grab active:cursor-grabbing text-slate-400 hover:text-slate-200 p-0.5"
                    title="Drag to reorder"
                  >
                    <GripVertical className="w-3.5 h-3.5" />
                  </span>

                  {/* Market Selector */}
                  <select
                    value={pane.symbol}
                    onChange={(e) => handleUpdatePane(pane.id, { symbol: e.target.value, bucketStep: 0 })}
                    aria-label={`Screen ${idx + 1} Market`}
                    className="px-2 py-1 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 font-mono font-semibold text-[11px]"
                  >
                    {MARKET_CATALOG.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.id}
                      </option>
                    ))}
                  </select>

                  {/* Module Selector */}
                  <select
                    value={pane.module}
                    onChange={(e) => handleUpdatePane(pane.id, { module: e.target.value as PaneModuleId })}
                    aria-label={`Screen ${idx + 1} Module`}
                    className="px-2 py-1 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0b0e14] text-slate-800 dark:text-slate-200 text-[11px] font-medium"
                  >
                    {MODULE_OPTIONS.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label}
                      </option>
                    ))}
                  </select>

                  {/* Timeframe Selector for chart modules */}
                  {pane.module === 'superchart' && (
                    <select
                      value={pane.timeframe}
                      onChange={(e) =>
                        handleUpdatePane(pane.id, { timeframe: e.target.value as OrderflowTimeframe })
                      }
                      aria-label={`Screen ${idx + 1} Timeframe`}
                      className="px-1.5 py-1 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0b0e14] text-sky-400 font-mono text-[11px]"
                    >
                      {PANE_TIMEFRAMES.map((tf) => (
                        <option key={tf} value={tf}>
                          {tf}
                        </option>
                      ))}
                    </select>
                  )}

                  {/* Quick Colorway Switcher for Superchart */}
                  {pane.module === 'superchart' && (
                    <select
                      value={pane.colorway}
                      onChange={(e) => handleUpdatePane(pane.id, { colorway: e.target.value as CandleColorway })}
                      aria-label={`Screen ${idx + 1} Colorway`}
                      className="px-1.5 py-1 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0b0e14] text-slate-500 dark:text-slate-300 text-[11px] hidden sm:inline-block"
                    >
                      {COLORWAY_OPTIONS.map((cw) => (
                        <option key={cw.id} value={cw.id}>
                          {cw.label}
                        </option>
                      ))}
                    </select>
                  )}

                  {/* Linked Crosshair & Symbol Sync Group */}
                  <select
                    value={pane.syncGroup || 'none'}
                    onChange={(e) => handleUpdatePane(pane.id, { syncGroup: e.target.value as WorkspaceSyncGroup })}
                    aria-label={`Screen ${idx + 1} Sync Group`}
                    title="Sync symbol & crosshair across screens in same group"
                    className={`px-1.5 py-1 rounded border text-[11px] font-mono ${
                      pane.syncGroup === 'A'
                        ? 'border-amber-500/60 bg-amber-500/15 text-amber-300'
                        : pane.syncGroup === 'B'
                          ? 'border-cyan-500/60 bg-cyan-500/15 text-cyan-300'
                          : 'border-[var(--dc-border)] bg-white dark:bg-[#0b0e14] text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    <option value="none">Sync: Off</option>
                    <option value="A">Sync A</option>
                    <option value="B">Sync B</option>
                  </select>
                </div>

                {/* Live Telemetry + Layout Controls */}
                <div className="flex items-center gap-1.5 font-mono tabular-nums">
                  <span className="text-[11px] text-slate-700 dark:text-slate-200 font-semibold mr-1">
                    {fmtDynamicPrice(spot)}
                  </span>
                  <span className="hidden xl:inline text-[10px] text-slate-500 dark:text-slate-400 mr-1">
                    GEX {fmtCompactMillions(netGex)}
                  </span>

                  {pane.module === 'superchart' && (() => {
                    const paneFp = pane.showFootprint ?? defaultShowFootprint;
                    return (
                      <button
                        type="button"
                        onClick={() => handleUpdatePane(pane.id, { showFootprint: !paneFp })}
                        title="Toggle Footprint clusters inside candles for this screen"
                        className={`px-1.5 py-0.5 rounded border text-[10px] font-medium transition-colors whitespace-nowrap ${
                          paneFp
                            ? 'border-sky-500/60 bg-sky-500/15 text-sky-300'
                            : 'border-[var(--dc-border)] text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        {paneFp ? 'FP: On' : 'OHLC'}
                      </button>
                    );
                  })()}

                  {!isMax && maxAllowedCols > 1 && (
                    <div className="hidden md:flex items-center border border-[var(--dc-border)] rounded overflow-hidden text-[10px]">
                      {([1, 2, 3] as Array<1 | 2 | 3>)
                        .filter((s) => s <= maxAllowedCols)
                        .map((s) => (
                          <button
                            key={s}
                            type="button"
                            onClick={() => handleUpdatePane(pane.id, { colSpan: s })}
                            className={`px-1.5 py-0.5 ${
                              effectiveSpan === s
                                ? 'bg-sky-600 text-white'
                                : 'text-slate-500 hover:text-slate-200'
                            }`}
                            title={`Span ${s} column${s > 1 ? 's' : ''}`}
                          >
                            {s}x
                          </button>
                        ))}
                    </div>
                  )}

                  {!isMax && panes.length > 1 && (
                    <>
                      <button
                        type="button"
                        onClick={() => handleMovePane(pane.id, -1)}
                        disabled={idx === 0}
                        title="Move left / up"
                        className="p-1 rounded border border-[var(--dc-border)] text-slate-400 hover:text-slate-100 disabled:opacity-30"
                      >
                        <ArrowLeft className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => handleMovePane(pane.id, 1)}
                        disabled={idx === panes.length - 1}
                        title="Move right / down"
                        className="p-1 rounded border border-[var(--dc-border)] text-slate-400 hover:text-slate-100 disabled:opacity-30"
                      >
                        <ArrowRight className="w-3 h-3" />
                      </button>
                    </>
                  )}

                  <button
                    type="button"
                    onClick={() => setMaximizedPaneId(isMax ? null : pane.id)}
                    title={isMax ? 'Restore grid' : 'Maximize screen'}
                    className="p-1 rounded border border-[var(--dc-border)] text-slate-400 hover:text-sky-400"
                  >
                    {isMax ? <Minimize2 className="w-3 h-3" /> : <Maximize2 className="w-3 h-3" />}
                  </button>

                  {panes.length > 1 && (
                    <button
                      type="button"
                      onClick={() => handleRemovePane(pane.id)}
                      title="Remove screen"
                      className="p-1 rounded border border-[var(--dc-border)] text-slate-400 hover:text-rose-400"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </div>
              </div>

              {/* Pane Content */}
              <div className="min-w-0">
                {pane.module === 'superchart' && (
                  <OrderflowFootprintChart
                    symbol={pane.symbol}
                    candles={series?.candles || EMPTY_ARR}
                    timeframe={pane.timeframe}
                    bucketStep={pane.bucketStep}
                    candleLimit={paneCandleLimitById[pane.id] ?? 16}
                    endTs={paneEndTs}
                    lastUpdatedMs={series?.lastUpdatedMs || 0}
                    autoRefresh={autoRefresh}
                    historyBarsCount={series?.historyBarsCount || 0}
                    liveTicksCount={series?.liveTicksCount || 0}
                    localCachedCount={series?.candles.length || 0}
                    historySource={series?.historySource || ''}
                    unavailableReason={series?.unavailableReason || ''}
                    gexLevels={snap?.gex_levels_top || EMPTY_ARR}
                    gexKeyLevels={snap?.gex_key_levels || EMPTY_ARR}
                    liveSpot={spot}
                    callWallNq={callWall}
                    putWallNq={putWall}
                    gammaFlipNq={gammaFlip}
                    netGex={netGex}
                    netDex={netDex}
                    dataCoverage={snap?.data_coverage}
                    isLoadingOlder={series?.isLoadingOlder || false}
                    domBids={snap?.orderflow?.dom_top_bids || EMPTY_ARR}
                    domAsks={snap?.orderflow?.dom_top_asks || EMPTY_ARR}
                    timezone={timezone}
                    onTimezoneChange={onTimezoneChange}
                    defaultColorway={pane.colorway}
                    canvasHeightOverride={canvasHeightPx}
                    showFootprint={pane.showFootprint ?? defaultShowFootprint}
                    onShowFootprintChange={(next) => handleUpdatePane(pane.id, { showFootprint: next })}
                    syncHoverTs={
                      pane.syncGroup === 'A' || pane.syncGroup === 'B'
                        ? syncHoverByGroup[pane.syncGroup]
                        : null
                    }
                    syncHoverPrice={
                      pane.syncGroup === 'A' || pane.syncGroup === 'B'
                        ? syncHoverPriceByGroup[pane.syncGroup] ?? selectedCrossPrice[pane.syncGroup]
                        : null
                    }
                    onHoverCandleTsChange={
                      pane.syncGroup === 'A' || pane.syncGroup === 'B'
                        ? (ts) => {
                            const grp = pane.syncGroup as 'A' | 'B';
                            setSyncHoverByGroup((prev) => (prev[grp] === ts ? prev : { ...prev, [grp]: ts }));
                          }
                        : undefined
                    }
                    onHoverPriceChange={
                      pane.syncGroup === 'A' || pane.syncGroup === 'B'
                        ? (px) => {
                            const grp = pane.syncGroup as 'A' | 'B';
                            setSyncHoverPriceByGroup((prev) => (prev[grp] === px ? prev : { ...prev, [grp]: px }));
                          }
                        : undefined
                    }
                    pinnedGammaStrikes={pinnedGammaStrikesBySym?.[pane.symbol]}
                    intradayGexMigration={snap?.intraday_gex_migration}
                    cloudDrawings={cloudDrawingsBySym?.[pane.symbol]}
                    cloudFixedVp={cloudFixedVpBySym?.[pane.symbol]}
                    onCloudChartStateChange={onCloudChartStateChange}
                    cloudPrefs={cloudPrefs}
                    onCloudPrefsChange={onCloudPrefsChange}
                    onTimeframeChange={(tf) => handleUpdatePane(pane.id, { timeframe: tf })}
                    onBucketStepChange={(step) => handleUpdatePane(pane.id, { bucketStep: step })}
                    onCandleLimitChange={(limit) =>
                      setPaneCandleLimitById((prev) => ({ ...prev, [pane.id]: limit }))
                    }
                    onEndTsChange={(nextEndTs) => {
                      setPaneEndTsById((prev) => ({ ...prev, [pane.id]: nextEndTs }));
                      const nextKey = seriesKeyForPane(pane, nextEndTs);
                      void fetchSeriesCandles(nextKey, pane.symbol, pane.timeframe, pane.bucketStep, nextEndTs, true);
                    }}
                    onNeedOlderHistory={(oldestTs) => {
                      void handleNeedOlderHistory(pane, oldestTs, paneEndTs);
                    }}
                    onNeedWindowFootprint={(windowEndTs) => {
                      const targetEndTs = windowEndTs && windowEndTs > 0 ? windowEndTs : paneEndTs;
                      void fetchSeriesCandles(
                        seriesKeyForPane(pane, targetEndTs),
                        pane.symbol,
                        pane.timeframe,
                        pane.bucketStep,
                        targetEndTs,
                        true,
                      );
                    }}
                  />
                )}

                {pane.module === 'dom' && (
                  <div className="p-2" style={{ minHeight: 460, maxHeight: canvasHeightPx + 180, overflowY: 'auto' }}>
                    <VerticalDomLadder
                      symbol={pane.symbol}
                      bestBid={snap?.orderflow?.best_bid || 0}
                      bestAsk={snap?.orderflow?.best_ask || 0}
                      liveSpot={spot}
                      cvd={snap?.orderflow?.cvd || 0}
                      bids={snap?.orderflow?.dom_top_bids || []}
                      asks={snap?.orderflow?.dom_top_asks || []}
                      callWallNq={callWall}
                      putWallNq={putWall}
                      gammaFlipNq={gammaFlip}
                      absorptions={snap?.orderflow?.absorptions || []}
                      domAnomalies={snap?.orderflow?.dom_anomalies || []}
                      defaultDepthCount={100}
                    />
                  </div>
                )}

                {pane.module === 'gex_dex' && (() => {
                  const grp = pane.syncGroup === 'A' || pane.syncGroup === 'B' ? pane.syncGroup : null;
                  const activePx = grp ? (syncHoverPriceByGroup[grp] ?? selectedCrossPrice[grp]) : null;
                  const highlightStrike = (px: number | null | undefined) => {
                    if (!grp || !px || !Number.isFinite(px)) return;
                    setSelectedCrossPrice((prev) => ({ ...prev, [grp]: px }));
                    setSyncHoverPriceByGroup((prev) => ({ ...prev, [grp]: px }));
                  };
                  return (
                    <div className="p-2 space-y-2" style={{ maxHeight: canvasHeightPx + 90, overflowY: 'auto' }}>
                      <div className="grid grid-cols-4 gap-2 text-[11px] font-mono tabular-nums px-1">
                        <button
                          type="button"
                          onClick={() => highlightStrike(callWall)}
                          title={grp ? `Highlight Call Wall on Sync ${grp} panes` : 'Assign Sync A/B to cross-highlight levels'}
                          className={`dc-subpanel px-2 py-1.5 rounded text-left transition-colors ${
                            activePx !== null && callWall !== null && Math.abs(activePx - callWall) < 0.01
                              ? 'ring-1 ring-emerald-400 bg-emerald-500/10'
                              : 'hover:bg-slate-800/60'
                          }`}
                        >
                          <div className="text-[10px] text-slate-500">Call Wall</div>
                          <div className="text-emerald-400 font-semibold">{fmtDynamicPrice(callWall)}</div>
                        </button>
                        <button
                          type="button"
                          onClick={() => highlightStrike(gammaFlip)}
                          title={grp ? `Highlight Gamma Flip on Sync ${grp} panes` : 'Assign Sync A/B to cross-highlight levels'}
                          className={`dc-subpanel px-2 py-1.5 rounded text-left transition-colors ${
                            activePx !== null && gammaFlip !== null && Math.abs(activePx - gammaFlip) < 0.01
                              ? 'ring-1 ring-amber-400 bg-amber-500/10'
                              : 'hover:bg-slate-800/60'
                          }`}
                        >
                          <div className="text-[10px] text-slate-500">Gamma Flip</div>
                          <div className="text-amber-400 font-semibold">{fmtDynamicPrice(gammaFlip)}</div>
                        </button>
                        <button
                          type="button"
                          onClick={() => highlightStrike(putWall)}
                          title={grp ? `Highlight Put Wall on Sync ${grp} panes` : 'Assign Sync A/B to cross-highlight levels'}
                          className={`dc-subpanel px-2 py-1.5 rounded text-left transition-colors ${
                            activePx !== null && putWall !== null && Math.abs(activePx - putWall) < 0.01
                              ? 'ring-1 ring-rose-400 bg-rose-500/10'
                              : 'hover:bg-slate-800/60'
                          }`}
                        >
                          <div className="text-[10px] text-slate-500">Put Wall</div>
                          <div className="text-rose-400 font-semibold">{fmtDynamicPrice(putWall)}</div>
                        </button>
                        <div className="dc-subpanel px-2 py-1.5 rounded">
                          <div className="text-[10px] text-slate-500">Net DEX</div>
                          <div className="text-sky-400 font-semibold">{fmtCompactMillions(netDex)}</div>
                        </div>
                      </div>
                      <GexProfileChart
                        rows={snap?.gex_levels_top || []}
                        nqSpot={spot}
                        callWallNq={callWall}
                        putWallNq={putWall}
                        gammaFlipNq={gammaFlip}
                        chain={snap?.chain_sample || []}
                        underlyingSpot={snap?.dealer_exposure?.spot_used || spot}
                        symbolLabel={pane.symbol}
                      />
                    </div>
                  );
                })()}

                {pane.module === 'tape' && (() => {
                  const tfCfg = tapeFilterByPane[pane.id] || { side: 'ALL' as const, minSize: 0 };
                  const rawTrades = snap?.orderflow?.recent_trades || [];
                  const filteredTrades = rawTrades
                    .filter((t) => {
                      if (tfCfg.side === 'BUY' && t.aggressor !== 'ASK_BUY') return false;
                      if (tfCfg.side === 'SELL' && t.aggressor !== 'BID_SELL') return false;
                      if (tfCfg.minSize > 0 && t.size < tfCfg.minSize) return false;
                      return true;
                    })
                    .slice(0, 80);
                  const grp = pane.syncGroup === 'A' || pane.syncGroup === 'B' ? pane.syncGroup : null;
                  const cvd = snap?.orderflow?.cvd ?? 0;

                  return (
                    <div className="flex flex-col" style={{ maxHeight: canvasHeightPx + 90 }}>
                      <div className="px-2.5 py-1.5 border-b border-[var(--dc-border)] bg-slate-100/50 dark:bg-[#0d121a] flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono">
                        <div className="flex items-center gap-1">
                          {(['ALL', 'BUY', 'SELL'] as const).map((side) => (
                            <button
                              key={side}
                              type="button"
                              onClick={() =>
                                setTapeFilterByPane((prev) => ({
                                  ...prev,
                                  [pane.id]: { ...tfCfg, side },
                                }))
                              }
                              className={`px-1.5 py-0.5 rounded border transition-colors ${
                                tfCfg.side === side
                                  ? side === 'BUY'
                                    ? 'border-emerald-500/60 bg-emerald-500/20 text-emerald-300'
                                    : side === 'SELL'
                                      ? 'border-rose-500/60 bg-rose-500/20 text-rose-300'
                                      : 'border-sky-500/60 bg-sky-500/20 text-sky-300'
                                  : 'border-[var(--dc-border)] text-slate-400 hover:text-slate-200'
                              }`}
                            >
                              {side}
                            </button>
                          ))}
                          <span className="mx-1 text-slate-600">|</span>
                          {[0, 5, 25, 100].map((sz) => (
                            <button
                              key={sz}
                              type="button"
                              onClick={() =>
                                setTapeFilterByPane((prev) => ({
                                  ...prev,
                                  [pane.id]: { ...tfCfg, minSize: sz },
                                }))
                              }
                              className={`px-1.5 py-0.5 rounded border transition-colors ${
                                tfCfg.minSize === sz
                                  ? 'border-amber-500/60 bg-amber-500/15 text-amber-300'
                                  : 'border-[var(--dc-border)] text-slate-400 hover:text-slate-200'
                              }`}
                            >
                              {sz === 0 ? 'All Sz' : `≥${sz}`}
                            </button>
                          ))}
                        </div>
                        <span className={cvd >= 0 ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                          CVD {cvd >= 0 ? '+' : ''}
                          {cvd.toFixed(1)}
                        </span>
                      </div>

                      <div className="overflow-x-auto overflow-y-auto flex-1">
                        <table className="w-full text-xs text-left border-collapse">
                          <thead className="bg-slate-100/80 dark:bg-[#151b26] text-slate-500 dark:text-slate-400 border-b border-[var(--dc-border)] sticky top-0">
                            <tr>
                              <th className="py-1.5 px-3 font-medium">Time ({getTimezoneSuffix(timezone)})</th>
                              <th className="py-1.5 px-3 font-medium">Side</th>
                              <th className="py-1.5 px-3 font-medium text-right">Price</th>
                              <th className="py-1.5 px-3 font-medium text-right">Size</th>
                              <th className="py-1.5 px-3 font-medium text-right">Delta</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800/70 font-mono tabular-nums">
                            {filteredTrades.length === 0 ? (
                              <tr>
                                <td colSpan={5} className="py-8 text-center font-sans text-slate-400">
                                  {rawTrades.length === 0
                                    ? `Syncing ${pane.symbol} Time & Sales...`
                                    : 'No prints match the active filter.'}
                                </td>
                              </tr>
                            ) : (
                              filteredTrades.map((t, tIdx) => (
                                <tr
                                  key={`${t.time}-${tIdx}`}
                                  onClick={() => {
                                    if (!grp) return;
                                    setSelectedCrossPrice((prev) => ({ ...prev, [grp]: t.price }));
                                    setSyncHoverPriceByGroup((prev) => ({ ...prev, [grp]: t.price }));
                                  }}
                                  title={grp ? `Click to highlight ${fmtDynamicPrice(t.price)} on Sync ${grp} panes` : undefined}
                                  className={`hover:bg-slate-50 dark:hover:bg-slate-800/50 ${
                                    grp ? 'cursor-pointer' : ''
                                  } ${
                                    grp && selectedCrossPrice[grp] === t.price ? 'bg-sky-500/10' : ''
                                  }`}
                                >
                                  <td className="py-1 px-3 text-slate-500 dark:text-slate-400">
                                    {t.time ? formatClock(t.time, timezone) : '—'}
                                  </td>
                                  <td
                                    className={`py-1 px-3 font-medium ${
                                      t.aggressor === 'ASK_BUY'
                                        ? 'text-emerald-600 dark:text-emerald-400'
                                        : 'text-rose-600 dark:text-rose-400'
                                    }`}
                                  >
                                    {t.aggressor === 'ASK_BUY' ? 'BUY' : 'SELL'}
                                  </td>
                                  <td className="py-1 px-3 text-right text-slate-900 dark:text-slate-100">
                                    {fmtDynamicPrice(t.price)}
                                  </td>
                                  <td className="py-1 px-3 text-right text-slate-700 dark:text-slate-300">
                                    {t.size.toFixed(2)}
                                  </td>
                                  <td
                                    className={`py-1 px-3 text-right ${
                                      t.tick_delta >= 0
                                        ? 'text-emerald-600 dark:text-emerald-400'
                                        : 'text-rose-600 dark:text-rose-400'
                                    }`}
                                  >
                                    {t.tick_delta >= 0 ? '+' : ''}
                                    {t.tick_delta.toFixed(2)}
                                  </td>
                                </tr>
                              ))
                            )}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  );
                })()}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
