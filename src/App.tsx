import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bell,
  BellRing,
  Cloud,
  CloudOff,
  KeyRound,
  LogOut,
  Moon,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Settings,
  Sparkles,
  Sun,
  Trash2,
  X,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import {
  resolveActiveGexView,
  type BacktestRunResult,
  type ChartTimezone,
  type CmeFeedAdapterId,
  type CmeFeedStatusResponse,
  type GexExpiryFilter,
  type GexFeedMode,
  type HistoricalGexLookup,
  type PublicSnapshot,
} from './lib/quantMath';
import { formatZoneStamp } from './components/chart/chartTimeAndSession';
import { MARKET_CATALOG, type MarketGroup } from './lib/marketCatalog';
import { GexHeatmap3D } from './components/GexHeatmap3D';
import { GexProfileChart } from './components/GexProfileChart';
import { VixCorrelationChart } from './components/VixCorrelationChart';
import { OptionsChainMatrix } from './components/OptionsChainMatrix';
import { OrderflowView } from './components/OrderflowView';
import { HistoricalGexPanel } from './components/HistoricalGexPanel';
import { GexMigrationTracker } from './components/GexAnalyticsPanels';
import { GreeksWorkspace } from './components/GreeksWorkspace';
import { BacktestingWorkspace } from './components/BacktestingWorkspace';
import { PapertradeWorkspace, type PaperSession } from './components/PapertradeWorkspace';
import { MultiWorkspaceGrid, type SavedWorkspaceTemplate } from './components/MultiWorkspaceGrid';
import { OptionalApisModal } from './components/OptionalApisModal';
import { DataFilesPanel } from './components/DataFilesPanel';
import { guardedFetch } from './lib/fetchGuard';
import type { ChartDrawing, FixedVpRange } from './components/OrderflowFootprintChart';
import {
  clearAllDeepGexLocalStorage,
  clearAllOrderflowIdb,
  deleteLocalStorageCacheKey,
  deleteOrderflowSeriesFromIdb,
  listIdbSeriesSummary,
  listLocalStorageCacheSummary,
  type IdbSeriesSummary,
  type LocalStorageCacheItem,
} from './lib/orderflowStorage';
import {
  deleteBacktestRunFromCloud,
  deleteMultiTemplateFromCloud,
  deletePaperSessionFromCloud,
  formatCloudSyncError,
  loadAllCloudSyncData,
  saveBacktestRunToCloud,
  saveChartStateToCloud,
  saveMultiTemplateToCloud,
  savePaperSessionToCloud,
  saveUserSettingsToCloud,
  signInWithGoogleCloud,
  signOutCloud,
  subscribeAuthUser,
  type SupportedCloudSymbol,
} from './lib/firebase';

const MARKET_GROUPS: MarketGroup[] = ['Indices', 'Commodities', 'Crypto'];
const PRICE_ALERTS_STORAGE_KEY = 'deepgex_price_alerts_v1';
const TIMEZONE_STORAGE_KEY = 'deepgex_timezone_v1';
const SUPPORTED_CLOUD_SYMBOLS = new Set<SupportedCloudSymbol>(['NQ', 'ES', 'GC', 'BTC']);
const EMPTY_ARRAY: never[] = [];
const EMPTY_SNAPSHOT_ORDERFLOW = {
  mode: 'hyperliquid' as const,
  best_bid: 0,
  best_ask: 0,
  cvd: 0,
  dom_top_bids: EMPTY_ARRAY,
  dom_top_asks: EMPTY_ARRAY,
  recent_trades: EMPTY_ARRAY,
};

interface PriceAlertRule {
  id: string;
  symbol: string;
  targetPrice: number;
  direction: 'ABOVE' | 'BELOW';
  triggeredAt?: number;
}

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function fmtPrice(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val) || val === 0) return '—';
  const digits = Math.abs(val) < 10 ? 3 : 2;
  return val.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

const PINNED_GAMMA_STORAGE_KEY = 'deepgex_pinned_gamma_strikes_v1';

type MainTabId = 'realtime' | 'greeks' | 'multiscreen' | 'papertrade' | 'backtesting' | 'settings';
type RealtimeSubTab = 'superchart' | 'gex_greeks';
type SettingsSubTab = 'health' | 'files' | 'ai' | 'memory';

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

class TerminalErrorBoundary extends React.Component<{ children: React.ReactNode }, ErrorBoundaryState> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, message: error?.message || 'Unexpected workspace rendering error.' };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('[DeepGEX ErrorBoundary]', error, info.componentStack);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen flex items-center justify-center bg-[#090b0f] text-slate-100 p-6">
          <div className="max-w-md w-full border border-rose-500/40 bg-[#10141c] rounded-lg p-5 space-y-3">
            <h2 className="text-sm font-semibold text-rose-400">Workspace Recovery</h2>
            <p className="text-xs text-slate-300 font-mono break-words">{this.state.message}</p>
            <button
              type="button"
              onClick={() => this.setState({ hasError: false, message: '' })}
              className="px-3 py-1.5 rounded bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold"
            >
              Reload View
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function DeepGexTerminalApp() {
  const [activeTab, setActiveTab] = useState<MainTabId>('realtime');
  const [realtimeSubTab, setRealtimeSubTab] = useState<RealtimeSubTab>('superchart');
  const [settingsSubTab, setSettingsSubTab] = useState<SettingsSubTab>('health');
  const [selectedSymbol, setSelectedSymbol] = useState<string>('NQ');
  const [aiStatus, setAiStatus] = useState<{
    anyConfigured: boolean;
    defaultProvider: string | null;
    configured: { gemini: boolean; openai: boolean; anthropic: boolean };
    models?: { gemini: string; openai: string; anthropic: string };
    envGuide?: Array<{
      id: string;
      label: string;
      envVar: string;
      modelEnvVar: string;
      defaultModel: string;
      configured: boolean;
    }>;
  } | null>(null);
  const [aiPreferredProvider, setAiPreferredProvider] = useState<string>(() => {
    try {
      return localStorage.getItem('deepgex_ai_provider_v1') || 'auto';
    } catch {
      return 'auto';
    }
  });
  const refreshAiStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/ai/providers-status');
      if (res.ok) {
        setAiStatus(await res.json());
      }
    } catch {
      // non-fatal
    }
  }, []);
  useEffect(() => {
    void refreshAiStatus();
  }, [refreshAiStatus]);
  useEffect(() => {
    if (activeTab === 'settings' && settingsSubTab === 'ai') {
      void refreshAiStatus();
    }
  }, [activeTab, settingsSubTab, refreshAiStatus]);

  useEffect(() => {
    if (!MARKET_CATALOG.some((m) => m.id === selectedSymbol)) {
      setSelectedSymbol('NQ');
    }
  }, [selectedSymbol]);

  const [darkMode, setDarkMode] = useState(true);
  const [autoRefresh, setAutoRefresh] = useState<boolean>(true);
  const [timezone, setTimezone] = useState<ChartTimezone>(() => {
    try {
      const saved = localStorage.getItem(TIMEZONE_STORAGE_KEY);
      if (saved === 'ET' || saved === 'UTC' || saved === 'LOC') return saved;
    } catch {
      // ignore
    }
    return 'ET';
  });

  useEffect(() => {
    try {
      localStorage.setItem(TIMEZONE_STORAGE_KEY, timezone);
    } catch {
      // ignore
    }
  }, [timezone]);

  // GEX feed & expiry controls ('static' | 'delayed' | 'both')
  const [gexExpiry, setGexExpiry] = useState<GexExpiryFilter>('all');
  const [gexFeedMode, setGexFeedMode] = useState<GexFeedMode>(() => {
    try {
      const saved = localStorage.getItem('deepgex_gex_feed_mode_v1');
      if (saved === 'static' || saved === 'delayed' || saved === 'both') return saved;
    } catch {
      // ignore
    }
    return 'delayed';
  });

  useEffect(() => {
    try {
      localStorage.setItem('deepgex_gex_feed_mode_v1', gexFeedMode);
    } catch {
      // ignore
    }
  }, [gexFeedMode]);

  // GEX & Greeks module toggles (VIX Correlation & Options Chain off by default)
  const [showHistGex, setShowHistGex] = useState<boolean>(true);
  const [show3dGex, setShow3dGex] = useState<boolean>(true);
  const [showGexSplit, setShowGexSplit] = useState<boolean>(true);
  const [showMigration, setShowMigration] = useState<boolean>(true);
  const [showVixCorr, setShowVixCorr] = useState<boolean>(false);
  const [showChain, setShowChain] = useState<boolean>(false);
  const [showOptionalApis, setShowOptionalApis] = useState<boolean>(true);
  const [historicalGexReplay, setHistoricalGexReplay] = useState<HistoricalGexLookup | null>(null);
  const [pinnedGammaStrikesBySym, setPinnedGammaStrikesBySym] = useState<Record<string, number[]>>(() => {
    try {
      const raw = localStorage.getItem(PINNED_GAMMA_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed as Record<string, number[]>;
      }
    } catch {
      // ignore
    }
    return {};
  });

  useEffect(() => {
    try {
      localStorage.setItem(PINNED_GAMMA_STORAGE_KEY, JSON.stringify(pinnedGammaStrikesBySym));
    } catch {
      // ignore
    }
  }, [pinnedGammaStrikesBySym]);

  const handleTogglePinGammaStrike = useCallback(
    (strike: number) => {
      const rounded = Number(strike.toFixed(2));
      setPinnedGammaStrikesBySym((prev) => {
        const cur = prev[selectedSymbol] || [];
        const exists = cur.some((x) => Math.abs(x - rounded) < 0.01);
        const next = exists ? cur.filter((x) => Math.abs(x - rounded) >= 0.01) : [...cur, rounded].sort((a, b) => b - a);
        return { ...prev, [selectedSymbol]: next };
      });
    },
    [selectedSymbol],
  );

  const handleClearPinnedGammaStrikes = useCallback(() => {
    setPinnedGammaStrikesBySym((prev) => ({ ...prev, [selectedSymbol]: [] }));
  }, [selectedSymbol]);

  // Firebase Auth + Cloud Sync state
  const [authUser, setAuthUser] = useState<User | null>(null);
  const [authBusy, setAuthBusy] = useState<boolean>(false);
  const [cloudLoading, setCloudLoading] = useState<boolean>(false);
  const [cloudError, setCloudError] = useState<string>('');
  const [cloudSyncedAt, setCloudSyncedAt] = useState<number | null>(null);
  const [cloudDrawingsBySym, setCloudDrawingsBySym] = useState<Record<string, ChartDrawing[]>>({});
  const [cloudFixedVpBySym, setCloudFixedVpBySym] = useState<Record<string, FixedVpRange | null>>({});
  const [cloudPrefs, setCloudPrefs] = useState<Record<string, unknown>>({});
  const [cloudPaperSessions, setCloudPaperSessions] = useState<PaperSession[]>([]);
  const [cloudMultiTemplates, setCloudMultiTemplates] = useState<SavedWorkspaceTemplate[]>([]);
  const [cloudBacktestRuns, setCloudBacktestRuns] = useState<BacktestRunResult[]>([]);

  // Debounce timer refs for cloud sync writes
  const chartWriteTimersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const prefsWriteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const paperWriteTimersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const authUidRef = useRef<string | null>(null);
  authUidRef.current = authUser?.uid ?? null;
  const cloudHydratedUidRef = useRef<string | null>(null);

  // Memory & Cache Manager state (Settings -> Memory)
  const [idbSummary, setIdbSummary] = useState<IdbSeriesSummary[]>([]);
  const [lsSummary, setLsSummary] = useState<LocalStorageCacheItem[]>([]);
  const [memLoading, setMemLoading] = useState<boolean>(false);
  const [confirmPurgeTarget, setConfirmPurgeTarget] = useState<null | 'idb' | 'ls'>(null);
  const [memStatusNote, setMemStatusNote] = useState<string>('');

  // Price Alerts (multi-symbol)
  const [priceAlerts, setPriceAlerts] = useState<PriceAlertRule[]>(() => {
    try {
      const raw = localStorage.getItem(PRICE_ALERTS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch {
      // ignore
    }
    return [];
  });
  const [showAlertPanel, setShowAlertPanel] = useState<boolean>(false);
  const [alertSymbolInput, setAlertSymbolInput] = useState<string>('NQ');
  const [alertTargetInput, setAlertTargetInput] = useState<string>('');
  const [alertDirectionInput, setAlertDirectionInput] = useState<'ABOVE' | 'BELOW'>('ABOVE');
  const [triggeredAlertBanner, setTriggeredAlertBanner] = useState<PriceAlertRule | null>(null);
  const [quotesBySymbol, setQuotesBySymbol] = useState<
    Record<string, { price: number; bid: number; ask: number; source: string }>
  >({});

  // CME Direct Feed Connectors (Settings -> Health)
  const [cmeStatus, setCmeStatus] = useState<CmeFeedStatusResponse | null>(null);
  const [cmeAdapter, setCmeAdapter] = useState<CmeFeedAdapterId>('auto');
  const [cmeNtHost, setCmeNtHost] = useState<string>('127.0.0.1');
  const [cmeNtPort, setCmeNtPort] = useState<string>('36900');
  const [cmeBusy, setCmeBusy] = useState<boolean>(false);
  const [cmeNote, setCmeNote] = useState<string>('');

  const [snapshot, setSnapshot] = useState<PublicSnapshot | null>(null);
  const [manualLoading, setManualLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [archiveSyncNote, setArchiveSyncNote] = useState<string>('');
  const [archiveSyncing, setArchiveSyncing] = useState<boolean>(false);

  const inFlightRef = useRef<boolean>(false);
  const activeSymbolRef = useRef<string>(selectedSymbol);
  activeSymbolRef.current = selectedSymbol;
  const activeExpiryRef = useRef<GexExpiryFilter>(gexExpiry);
  activeExpiryRef.current = gexExpiry;
  const lastSseMsgAtRef = useRef<number>(0);

  const refreshCloudSync = useCallback(async (user: User) => {
    setCloudError('');
    setCloudLoading(true);
    try {
      const bundle = await loadAllCloudSyncData(user.uid);
      const nextDrawings: Record<string, ChartDrawing[]> = {};
      const nextVp: Record<string, FixedVpRange | null> = {};
      for (const [sym, cs] of Object.entries(bundle.chartStates)) {
        if (Array.isArray(cs.drawings)) {
          nextDrawings[sym] = cs.drawings as unknown as ChartDrawing[];
        }
        if (cs.fixedVpRange && Number.isFinite(cs.fixedVpRange.startTs) && Number.isFinite(cs.fixedVpRange.endTs)) {
          nextVp[sym] = { t1: cs.fixedVpRange.startTs, t2: cs.fixedVpRange.endTs };
        } else {
          nextVp[sym] = null;
        }
      }
      setCloudDrawingsBySym(nextDrawings);
      setCloudFixedVpBySym(nextVp);

      if (bundle.settings) {
        setCloudPrefs(bundle.settings);
        const prefs = bundle.settings;
        if (typeof prefs.darkMode === 'boolean') setDarkMode(prefs.darkMode);
        if (typeof prefs.selectedSymbol === 'string' && MARKET_CATALOG.some((m) => m.id === prefs.selectedSymbol)) {
          setSelectedSymbol(prefs.selectedSymbol);
        }
        if (prefs.gexFeedMode === 'static' || prefs.gexFeedMode === 'delayed' || prefs.gexFeedMode === 'both') {
          setGexFeedMode(prefs.gexFeedMode);
        }
        if (prefs.gexExpiry === 'all' || prefs.gexExpiry === '0dte' || prefs.gexExpiry === 'weekly') {
          setGexExpiry(prefs.gexExpiry);
        }
        if (prefs.timezone === 'ET' || prefs.timezone === 'UTC' || prefs.timezone === 'LOC') {
          setTimezone(prefs.timezone);
        }
      }

      const hydratedPaper: PaperSession[] = Object.values(bundle.paperSessions)
        .filter((s) => s && typeof s.id === 'string')
        .map((s) => s as unknown as PaperSession);
      setCloudPaperSessions(hydratedPaper);

      const hydratedTpls: SavedWorkspaceTemplate[] = bundle.multiTemplates.map((t) => ({
        id: t.id,
        name: t.name,
        layout:
          t.layout === 'auto' ||
          t.layout === '1x1' ||
          t.layout === '1x2' ||
          t.layout === '2x1' ||
          t.layout === '2x2' ||
          t.layout === '3x2'
            ? t.layout
            : '2x1',
        heightPreset:
          t.heightPreset === 'compact' || t.heightPreset === 'tall' ? t.heightPreset : 'standard',
        panes: t.panes as unknown as SavedWorkspaceTemplate['panes'],
      }));
      setCloudMultiTemplates(hydratedTpls);

      const hydratedRuns: BacktestRunResult[] = bundle.backtestRuns.map((r) => ({
        ...(r.summary as unknown as Omit<BacktestRunResult, 'trades'>),
        id: r.runId,
        trades: r.trades as unknown as BacktestRunResult['trades'],
      }));
      setCloudBacktestRuns(hydratedRuns);
      cloudHydratedUidRef.current = user.uid;
      setCloudSyncedAt(Date.now());
      if (!bundle.settings) {
        void saveUserSettingsToCloud(user.uid, {
          darkMode,
          selectedSymbol,
          gexFeedMode,
          gexExpiry,
          timezone,
        }).catch(() => {
          // non-fatal initial prefs seed
        });
      }
    } catch (err) {
      setCloudError(formatCloudSyncError(err));
    } finally {
      setCloudLoading(false);
    }
  }, [darkMode, selectedSymbol, gexFeedMode, gexExpiry, timezone]);

  const refreshCloudSyncRef = useRef(refreshCloudSync);
  refreshCloudSyncRef.current = refreshCloudSync;

  // Subscribe to Firebase Auth & hydrate Cloud Sync data on login
  useEffect(() => {
    const unsub = subscribeAuthUser((user) => {
      setAuthUser(user);
      setCloudError('');
      if (!user) {
        cloudHydratedUidRef.current = null;
        setCloudLoading(false);
        return;
      }
      cloudHydratedUidRef.current = null;
      void refreshCloudSyncRef.current(user);
    });
    return () => {
      unsub();
    };
  }, []);

  // Cleanup pending debounce timers on unmount
  useEffect(() => {
    return () => {
      for (const t of Object.values(chartWriteTimersRef.current)) clearTimeout(t);
      if (prefsWriteTimerRef.current) clearTimeout(prefsWriteTimerRef.current);
      for (const t of Object.values(paperWriteTimersRef.current)) clearTimeout(t);
    };
  }, []);

  const handleGoogleSignIn = async () => {
    if (authBusy) return;
    setAuthBusy(true);
    setCloudError('');
    try {
      await signInWithGoogleCloud();
    } catch (err) {
      setCloudError(formatCloudSyncError(err));
    } finally {
      setAuthBusy(false);
    }
  };

  const handleGoogleSignOut = async () => {
    if (authBusy) return;
    setAuthBusy(true);
    try {
      await signOutCloud();
      setCloudSyncedAt(null);
      setCloudError('');
    } catch (err) {
      setCloudError(formatCloudSyncError(err));
    } finally {
      setAuthBusy(false);
    }
  };

  const handleCloudChartStateChange = useCallback(
    (rawSym: string, drawings: ChartDrawing[], fixedVp: FixedVpRange | null) => {
      const baseSym = rawSym.split(' ')[0].toUpperCase() as SupportedCloudSymbol;
      if (!SUPPORTED_CLOUD_SYMBOLS.has(baseSym)) return;

      setCloudDrawingsBySym((prev) => {
        const cur = prev[baseSym];
        if (cur === drawings) return prev;
        if (cur && cur.length === drawings.length && JSON.stringify(cur) === JSON.stringify(drawings)) {
          return prev;
        }
        return { ...prev, [baseSym]: drawings };
      });
      setCloudFixedVpBySym((prev) => {
        const cur = prev[baseSym];
        if (cur === fixedVp || (cur && fixedVp && cur.t1 === fixedVp.t1 && cur.t2 === fixedVp.t2)) {
          return prev;
        }
        return { ...prev, [baseSym]: fixedVp };
      });

      const uid = authUidRef.current;
      if (!uid || cloudHydratedUidRef.current !== uid) return;
      if (chartWriteTimersRef.current[baseSym]) clearTimeout(chartWriteTimersRef.current[baseSym]);
      chartWriteTimersRef.current[baseSym] = setTimeout(() => {
        const vpPayload =
          fixedVp && Number.isFinite(fixedVp.t1) && Number.isFinite(fixedVp.t2)
            ? { startTs: fixedVp.t1, endTs: fixedVp.t2 }
            : null;
        void saveChartStateToCloud(uid, baseSym, drawings as unknown as Record<string, unknown>[], vpPayload)
          .then((res) => {
            setCloudSyncedAt(Date.now());
            if (res?.drawingsTruncated) {
              setCloudError('Cloud note: only the first 80 drawings per symbol were synced to cloud.');
            }
          })
          .catch((err) => setCloudError(formatCloudSyncError(err)));
      }, 1500);
    },
    [],
  );

  const cloudPrefsRef = useRef<Record<string, unknown>>(cloudPrefs);
  cloudPrefsRef.current = cloudPrefs;

  const handleCloudPrefsChange = useCallback((patch: Record<string, unknown>) => {
    const prev = cloudPrefsRef.current;
    let changed = false;
    for (const [k, v] of Object.entries(patch)) {
      if (prev[k] !== v && JSON.stringify(prev[k]) !== JSON.stringify(v)) {
        changed = true;
        break;
      }
    }
    if (!changed) return;

    const merged = { ...prev, ...patch };
    setCloudPrefs(merged);
    const uid = authUidRef.current;
    if (uid && cloudHydratedUidRef.current === uid) {
      if (prefsWriteTimerRef.current) clearTimeout(prefsWriteTimerRef.current);
      prefsWriteTimerRef.current = setTimeout(() => {
        void saveUserSettingsToCloud(uid, merged)
          .then((res) => {
            setCloudSyncedAt(Date.now());
            if (res?.prefsTruncated) {
              setCloudError('Cloud note: preference map exceeded 64 keys and was trimmed for cloud sync.');
            }
          })
          .catch((err) => setCloudError(formatCloudSyncError(err)));
      }, 1500);
    }
  }, []);

  // Keep core workspace prefs synced to cloud when signed in (after initial hydration)
  useEffect(() => {
    if (!authUser || cloudHydratedUidRef.current !== authUser.uid) return;
    handleCloudPrefsChange({ darkMode, selectedSymbol, gexFeedMode, gexExpiry, timezone });
  }, [authUser, darkMode, selectedSymbol, gexFeedMode, gexExpiry, timezone, handleCloudPrefsChange]);

  const handleSyncPaperSessionToCloud = useCallback((sess: PaperSession) => {
    const uid = authUidRef.current;
    if (!uid || !sess?.id) return;
    if (paperWriteTimersRef.current[sess.id]) clearTimeout(paperWriteTimersRef.current[sess.id]);
    paperWriteTimersRef.current[sess.id] = setTimeout(() => {
      void savePaperSessionToCloud(uid, sess.id, sess as unknown as Record<string, unknown>)
        .then(() => setCloudSyncedAt(Date.now()))
        .catch((err) => setCloudError(formatCloudSyncError(err)));
    }, 1500);
  }, []);

  const handleDeletePaperSessionFromCloud = useCallback((sessionId: string) => {
    const uid = authUidRef.current;
    if (!uid || !sessionId) return;
    void deletePaperSessionFromCloud(uid, sessionId)
      .then(() => setCloudSyncedAt(Date.now()))
      .catch((err) => setCloudError(formatCloudSyncError(err)));
  }, []);

  const handleSaveMultiTemplateToCloud = useCallback((tpl: SavedWorkspaceTemplate) => {
    const uid = authUidRef.current;
    if (!uid || !tpl?.id) return;
    void saveMultiTemplateToCloud(
      uid,
      tpl.id,
      tpl.name,
      tpl.layout,
      tpl.panes as unknown as Record<string, unknown>[],
      tpl.heightPreset || 'standard',
    )
      .then(() => setCloudSyncedAt(Date.now()))
      .catch((err) => setCloudError(formatCloudSyncError(err)));
  }, []);

  const handleDeleteMultiTemplateFromCloud = useCallback((templateId: string) => {
    const uid = authUidRef.current;
    if (!uid) return;
    void deleteMultiTemplateFromCloud(uid, templateId)
      .then(() => setCloudSyncedAt(Date.now()))
      .catch((err) => setCloudError(formatCloudSyncError(err)));
  }, []);

  const handleSaveBacktestRunToCloud = useCallback((run: BacktestRunResult) => {
    const uid = authUidRef.current;
    if (!uid || !run?.id) return;
    const { trades, indicatorSeries: _ignoredSeries, ...summary } = run;
    void saveBacktestRunToCloud(
      uid,
      run.id,
      summary as unknown as Record<string, unknown>,
      trades as unknown as Record<string, unknown>[],
    )
      .then((res) => {
        setCloudSyncedAt(Date.now());
        if (res?.tradesTruncated) {
          setCloudError('Cloud note: first 250 trades of this backtest run were synced to cloud.');
        }
      })
      .catch((err) => setCloudError(formatCloudSyncError(err)));
  }, []);

  const handleDeleteBacktestRunFromCloud = useCallback((runId: string) => {
    const uid = authUidRef.current;
    if (!uid) return;
    void deleteBacktestRunFromCloud(uid, runId)
      .then(() => setCloudSyncedAt(Date.now()))
      .catch((err) => setCloudError(formatCloudSyncError(err)));
  }, []);

  useEffect(() => {
    setHistoricalGexReplay(null);
    setArchiveSyncNote('');
  }, [selectedSymbol]);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
  }, [darkMode]);

  const applySnapshotPayload = useCallback(
    (nextSnap: PublicSnapshot, fromSse: boolean = false) => {
      const isDelta = Boolean((nextSnap as unknown as { sse_delta?: boolean }).sse_delta);
      setSnapshot((prevSnap) => {
        if (isDelta) {
          if (!prevSnap || prevSnap.active_symbol !== nextSnap.active_symbol) {
            return prevSnap;
          }
          const wantedExp = activeExpiryRef.current;
          const prevExpFilter = prevSnap.dealer_exposure?.expiry_filter || 'all';
          const nextExpFilter = nextSnap.dealer_exposure?.expiry_filter || 'all';
          const keepFilteredGex = wantedExp !== 'all' && nextExpFilter === 'all' && prevExpFilter === wantedExp;
          const hasUpdatedLevels = !keepFilteredGex && Array.isArray(nextSnap.gex_levels_top) && nextSnap.gex_levels_top.length > 0;
          return {
            ...prevSnap,
            generated_at_iso: nextSnap.generated_at_iso || prevSnap.generated_at_iso,
            server_ts_ms: nextSnap.server_ts_ms || prevSnap.server_ts_ms,
            market_open: nextSnap.market_open ?? prevSnap.market_open,
            spots: nextSnap.spots || prevSnap.spots,
            spots_by_symbol: nextSnap.spots_by_symbol || prevSnap.spots_by_symbol,
            basis: nextSnap.basis || prevSnap.basis,
            orderflow: nextSnap.orderflow || prevSnap.orderflow,
            dealer_exposure: keepFilteredGex ? prevSnap.dealer_exposure : nextSnap.dealer_exposure || prevSnap.dealer_exposure,
            gex_key_levels: keepFilteredGex ? prevSnap.gex_key_levels : nextSnap.gex_key_levels || prevSnap.gex_key_levels,
            gex_levels_top: hasUpdatedLevels ? nextSnap.gex_levels_top : prevSnap.gex_levels_top,
          };
        }

        if (!prevSnap || prevSnap.active_symbol !== nextSnap.active_symbol) return nextSnap;

        // Preserve filtered expiry GEX when SSE pushes unfiltered 'all' snapshot
        const wantedExp = activeExpiryRef.current;
        const nextExpFilter = nextSnap.dealer_exposure?.expiry_filter || 'all';
        const prevExpFilter = prevSnap.dealer_exposure?.expiry_filter || 'all';
        if (fromSse && wantedExp !== 'all' && nextExpFilter === 'all' && prevExpFilter === wantedExp) {
          return {
            ...nextSnap,
            dealer_exposure: prevSnap.dealer_exposure,
            gex_key_levels: prevSnap.gex_key_levels,
            gex_levels_top: prevSnap.gex_levels_top,
            gex_surface: prevSnap.gex_surface,
            chain_sample: prevSnap.chain_sample,
          };
        }

        return nextSnap;
      });
      setErrorMsg('');
    },
    [],
  );

  const fetchSnapshot = useCallback(
    async (isManual: boolean = false) => {
      if (!isManual && inFlightRef.current) return;
      inFlightRef.current = true;
      const reqSym = selectedSymbol;
      const reqExpiry = gexExpiry;
      if (isManual) {
        setManualLoading(true);
        setErrorMsg('');
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 15_000);
      try {
        const baseUrl = `/api/live-public-snapshot?symbol=${encodeURIComponent(reqSym)}&gexExpiry=${reqExpiry}`;
        const url = isManual ? `${baseUrl}&force=1` : baseUrl;
        const res = await guardedFetch(url, { signal: controller.signal }, { bypassCooldown: isManual });
        if (!res) return;
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          let errMsg = `HTTP ${res.status}`;
          try {
            const parsed = JSON.parse(text);
            if (parsed?.error) errMsg = String(parsed.error);
          } catch {
            if (text && text.length < 160) errMsg = text;
          }
          if (res.status === 429 && !isManual) {
            return;
          }
          throw new Error(errMsg);
        }
        const data: PublicSnapshot = await res.json();
        if (activeSymbolRef.current !== reqSym) return;
        applySnapshotPayload(data, false);
      } catch (err) {
        if (isManual) {
          const aborted = err instanceof DOMException && err.name === 'AbortError';
          setErrorMsg(aborted ? 'Snapshot request timed out. Please retry.' : err instanceof Error ? err.message : 'Unable to load snapshot');
        }
      } finally {
        clearTimeout(timeoutId);
        inFlightRef.current = false;
        setManualLoading(false);
      }
    },
    [selectedSymbol, gexExpiry, applySnapshotPayload],
  );

  useEffect(() => {
    lastSseMsgAtRef.current = 0;
    void fetchSnapshot(false);
  }, [fetchSnapshot]);

  // Real-time SSE stream for instant WebSocket push updates
  useEffect(() => {
    if (!autoRefresh) return;
    const reqSym = selectedSymbol;
    const es = new EventSource(`/api/live-stream?symbol=${encodeURIComponent(reqSym)}`);
    es.onmessage = (ev) => {
      try {
        if (activeSymbolRef.current !== reqSym) return;
        const data: PublicSnapshot = JSON.parse(ev.data);
        lastSseMsgAtRef.current = Date.now();
        applySnapshotPayload(data, true);
        setManualLoading(false);
      } catch {
        // ignore malformed chunk
      }
    };
    return () => {
      es.close();
    };
  }, [selectedSymbol, autoRefresh, applySnapshotPayload]);

  // Periodic fallback polling (and refresh for filtered GEX expiries) without hammering proxy rate limits or closed markets
  useEffect(() => {
    if (!autoRefresh) return;
    if (snapshot && snapshot.active_symbol === selectedSymbol && snapshot.market_open === false) return;
    const intervalMs = gexExpiry === 'all' ? 10_000 : 15_000;
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      if (gexExpiry === 'all' && Date.now() - lastSseMsgAtRef.current < 12_000) return;
      void fetchSnapshot(false);
    }, intervalMs);
    return () => clearInterval(timer);
  }, [autoRefresh, gexExpiry, fetchSnapshot, snapshot?.active_symbol, snapshot?.market_open]);

  // Persist price alerts
  useEffect(() => {
    try {
      localStorage.setItem(PRICE_ALERTS_STORAGE_KEY, JSON.stringify(priceAlerts));
    } catch {
      // ignore
    }
  }, [priceAlerts]);

  // Poll lightweight multi-symbol quotes only when untriggered alerts exist for non-active symbols
  const hasNonActiveUntriggeredAlerts = useMemo(
    () => priceAlerts.some((rule) => !rule.triggeredAt && rule.symbol !== selectedSymbol),
    [priceAlerts, selectedSymbol],
  );

  useEffect(() => {
    if (!autoRefresh || !hasNonActiveUntriggeredAlerts) return;
    let alive = true;
    const poll = async () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      // SSE already delivers spots_by_symbol across all markets — only poll /api/quotes if SSE is stale
      if (Date.now() - lastSseMsgAtRef.current < 12_000) return;
      try {
        const res = await guardedFetch('/api/quotes');
        if (!res || !res.ok) return;
        const payload = await res.json();
        if (alive && payload?.quotes && typeof payload.quotes === 'object') {
          setQuotesBySymbol(payload.quotes);
        }
      } catch {
        // ignore transient quote poll errors
      }
    };
    void poll();
    const timer = setInterval(() => {
      void poll();
    }, 10_000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [autoRefresh, hasNonActiveUntriggeredAlerts]);

  // Evaluate price alerts across all symbols (visual banner only — no chimes/push notifications)
  useEffect(() => {
    if (priceAlerts.length === 0) return;
    const activeSym = snapshot?.active_symbol || selectedSymbol;
    const activeSpot = snapshot?.spots?.NQ?.price || 0;
    let newlyTriggered: PriceAlertRule | null = null;
    const nextAlerts = priceAlerts.map((rule) => {
      if (rule.triggeredAt) return rule;
      const spot =
        (rule.symbol === activeSym ? activeSpot : 0) ||
        snapshot?.spots_by_symbol?.[rule.symbol]?.price ||
        quotesBySymbol[rule.symbol]?.price ||
        0;
      if (!(spot > 0)) return rule;
      const hit =
        (rule.direction === 'ABOVE' && spot >= rule.targetPrice) ||
        (rule.direction === 'BELOW' && spot <= rule.targetPrice);
      if (!hit) return rule;
      const updated = { ...rule, triggeredAt: Date.now() };
      newlyTriggered = updated;
      return updated;
    });
    if (newlyTriggered) {
      setPriceAlerts(nextAlerts);
      setTriggeredAlertBanner(newlyTriggered);
    }
  }, [
    snapshot?.spots?.NQ?.price,
    snapshot?.spots_by_symbol,
    snapshot?.active_symbol,
    selectedSymbol,
    quotesBySymbol,
    priceAlerts,
  ]);

  const refreshMemorySummary = useCallback(async () => {
    setMemLoading(true);
    try {
      const [idbRows, lsRows] = await Promise.all([
        listIdbSeriesSummary(),
        Promise.resolve(listLocalStorageCacheSummary()),
      ]);
      setIdbSummary(idbRows);
      setLsSummary(lsRows);
    } finally {
      setMemLoading(false);
    }
  }, []);

  useEffect(() => {
    if (activeTab === 'settings' && settingsSubTab === 'memory') {
      void refreshMemorySummary();
    }
  }, [activeTab, settingsSubTab, refreshMemorySummary]);

  const loadCmeConfig = useCallback(async () => {
    try {
      const res = await fetch('/api/feeds/cme-config');
      if (!res.ok) return;
      const data: CmeFeedStatusResponse = await res.json();
      setCmeStatus(data);
      setCmeAdapter(data.activeAdapter);
      setCmeNtHost(data.ninjatrader.host || '127.0.0.1');
      setCmeNtPort(String(data.ninjatrader.port || 36900));
    } catch {
      // ignore initial status fetch error
    }
  }, []);

  useEffect(() => {
    if (activeTab === 'settings' && settingsSubTab === 'health') {
      void loadCmeConfig();
    }
  }, [activeTab, settingsSubTab, loadCmeConfig]);

  const handleSaveCmeConfig = async () => {
    if (cmeBusy) return;
    setCmeBusy(true);
    setCmeNote('');
    try {
      const res = await fetch('/api/feeds/cme-config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          activeAdapter: cmeAdapter,
          ninjatraderHost: cmeNtHost.trim() || '127.0.0.1',
          ninjatraderPort: Number(cmeNtPort) || 36900,
        }),
      });
      const payload = await res.json();
      if (!res.ok) throw new Error(payload.error || 'Failed to save CME adapter configuration');
      setCmeStatus(payload as CmeFeedStatusResponse);
      setCmeNote('CME feed adapter configuration saved.');
    } catch (err) {
      setCmeNote(err instanceof Error ? err.message : 'Unable to save adapter configuration');
    } finally {
      setCmeBusy(false);
    }
  };

  const handleProbeCmeFeed = async () => {
    if (cmeBusy) return;
    setCmeBusy(true);
    setCmeNote('Probing CME adapter connection...');
    try {
      const res = await fetch('/api/feeds/cme-probe', { method: 'POST' });
      const payload = await res.json();
      if (payload?.status) setCmeStatus(payload.status as CmeFeedStatusResponse);
      setCmeNote(payload?.detail || (payload?.ok ? 'Feed probe succeeded.' : 'Feed probe returned no live session.'));
    } catch (err) {
      setCmeNote(err instanceof Error ? err.message : 'CME feed probe failed');
    } finally {
      setCmeBusy(false);
    }
  };

  const handleSync1YArchive = async () => {
    if (archiveSyncing) return;
    setArchiveSyncing(true);
    setArchiveSyncNote('Syncing 1Y free history...');
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 45_000);
    try {
      const res = await fetch(`/api/orderflow/sync-archive?symbol=${encodeURIComponent(selectedSymbol)}&months=12`, {
        method: 'POST',
        signal: controller.signal,
      });
      const payload = await res.json();
      if (!res.ok) throw new Error(payload.error || 'Archive sync failed');
      const count = Number(payload.synced_bars || 0);
      setArchiveSyncNote(count > 0 ? `Synced ${count.toLocaleString()} historical bars` : 'Archive already up to date');
      await fetchSnapshot(true);
    } catch (err) {
      const aborted = err instanceof DOMException && err.name === 'AbortError';
      setArchiveSyncNote(aborted ? 'Archive sync timed out. Try again shortly.' : err instanceof Error ? err.message : 'Archive sync unavailable');
    } finally {
      clearTimeout(timeoutId);
      setArchiveSyncing(false);
    }
  };

  const mainNavItems: { id: MainTabId; label: string }[] = [
    { id: 'realtime', label: 'Real-Time' },
    { id: 'greeks', label: 'Greeks' },
    { id: 'multiscreen', label: 'Multi-Screen' },
    { id: 'papertrade', label: 'Papertrade' },
    { id: 'backtesting', label: 'Backtest' },
    { id: 'settings', label: 'Settings' },
  ];

  const keyLevelMap = useMemo(
    () => new Map((snapshot?.gex_key_levels || []).map((k) => [k.kind, k])),
    [snapshot?.gex_key_levels],
  );
  const cwLevel = keyLevelMap.get('CALL_WALL');
  const pwLevel = keyLevelMap.get('PUT_WALL');
  const flipLevel = keyLevelMap.get('GAMMA_FLIP');

  const orderflowImbalances = snapshot?.orderflow?.imbalances || [];
  const orderflowAbsorptions = snapshot?.orderflow?.absorptions || [];
  const underlyingSpot = snapshot?.dealer_exposure?.spot_used || snapshot?.spots?.QQQ?.price || 0;
  const mappedSpot = snapshot?.spots?.NQ?.price || 0;

  return (
    <div className="min-h-screen flex flex-col bg-[var(--dc-canvas)] text-slate-900 dark:text-slate-100">
      {/* Unified Compact Sticky Workspace Chrome */}
      <header className="sticky top-0 z-30 border-b border-[var(--dc-border)] bg-white/95 dark:bg-[#090b0f]/95 backdrop-blur">
        <div
          className={`mx-auto px-4 py-2 flex flex-wrap items-center justify-between gap-2.5 text-xs ${
            activeTab === 'multiscreen' ? 'max-w-[1760px]' : 'max-w-[1440px]'
          }`}
        >
          {/* Left: Brand, Market Selector, Live Price */}
          <div className="flex flex-wrap items-center gap-2.5">
            <a
              href="#realtime"
              onClick={(e) => {
                e.preventDefault();
                setActiveTab('realtime');
              }}
              className="text-sm font-bold tracking-tight text-slate-900 dark:text-slate-100 whitespace-nowrap shrink-0 font-display"
            >
              DeepGEX
            </a>

            <select
              value={selectedSymbol}
              onChange={(e) => setSelectedSymbol(e.target.value)}
              aria-label="Active Market"
              className="px-2 py-1 text-xs font-mono font-semibold rounded border border-[var(--dc-border)] bg-white dark:bg-[#10141c] text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-sky-500 max-w-[235px]"
            >
              {MARKET_GROUPS.map((grp) => (
                <optgroup key={grp} label={grp}>
                  {MARKET_CATALOG.filter((m) => m.group === grp).map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>

            <span className="font-mono tabular-nums font-semibold text-sky-500 dark:text-sky-400">
              {fmtPrice(mappedSpot)}
            </span>

            <span className="hidden xl:inline text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
              VIX <strong className="text-amber-400">{snapshot?.volatility?.vix ? snapshot.volatility.vix.toFixed(2) : '—'}</strong>
              {' · '}
              1σ <strong className="text-slate-200">{snapshot?.volatility?.expected_move?.primary_em ? `±${snapshot.volatility.expected_move.primary_em.toFixed(1)}` : '—'}</strong>
            </span>
          </div>

          {/* Center: Main Tabs + Inline Real-Time Sub-Tabs + GEX Feed Mode */}
          <div className="flex flex-wrap items-center gap-2">
            <nav className="flex items-center gap-1 p-0.5 rounded border border-[var(--dc-border)] dc-subpanel overflow-x-auto">
              {mainNavItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={`px-2.5 py-1 rounded text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                    activeTab === item.id
                      ? 'bg-sky-600 text-white shadow-sm'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </nav>

            {activeTab === 'realtime' && (
              <div className="flex items-center gap-0.5 p-0.5 rounded border border-[var(--dc-border)] dc-subpanel">
                {(
                  [
                    { id: 'superchart', label: 'Live Chart' },
                    { id: 'gex_greeks', label: 'GEX · DEX · 3D Map' },
                  ] as const
                ).map((sub) => (
                  <button
                    key={sub.id}
                    type="button"
                    onClick={() => setRealtimeSubTab(sub.id)}
                    className={`px-2.5 py-1 rounded text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                      realtimeSubTab === sub.id
                        ? 'bg-emerald-600 text-white'
                        : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                    }`}
                  >
                    {sub.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Right: Timezone, Stream Pause/Play, Alerts, Theme, Force Sync & Google Cloud Sync */}
          <div className="flex items-center gap-1.5 relative">
            <div
              className="flex items-center gap-0.5 p-0.5 rounded border border-[var(--dc-border)] dc-subpanel"
              title="Session & Chart Timezone"
            >
              {(['ET', 'UTC', 'LOC'] as const).map((tz) => (
                <button
                  key={tz}
                  type="button"
                  onClick={() => setTimezone(tz)}
                  className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold transition-colors ${
                    timezone === tz
                      ? 'bg-sky-600 text-white'
                      : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  {tz}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => setAutoRefresh((v) => !v)}
              className={`inline-flex items-center gap-1 px-2 py-1 rounded border font-mono text-[11px] font-medium transition-colors whitespace-nowrap shrink-0 ${
                autoRefresh
                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-500'
                  : 'border-[var(--dc-border)] dc-subpanel text-slate-500 dark:text-slate-300'
              }`}
              title="Pause / Resume Live Stream"
            >
              {autoRefresh ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
              <span>{autoRefresh ? 'Live' : 'Paused'}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setShowAlertPanel((v) => {
                  const next = !v;
                  if (next) {
                    setAlertSymbolInput(selectedSymbol);
                    if (!alertTargetInput && mappedSpot > 0) setAlertTargetInput(mappedSpot.toFixed(2));
                  }
                  return next;
                });
              }}
              className={`inline-flex items-center gap-1 px-2 py-1 rounded border text-[11px] transition-colors whitespace-nowrap shrink-0 ${
                priceAlerts.some((a) => !a.triggeredAt)
                  ? 'border-amber-500/40 bg-amber-500/10 text-amber-400'
                  : 'border-[var(--dc-border)] dc-subpanel text-slate-600 dark:text-slate-300'
              }`}
              title="Price Alerts"
            >
              {priceAlerts.some((a) => !a.triggeredAt) ? (
                <BellRing className="w-3.5 h-3.5" />
              ) : (
                <Bell className="w-3.5 h-3.5" />
              )}
              {priceAlerts.filter((a) => !a.triggeredAt).length > 0 && (
                <span>{priceAlerts.filter((a) => !a.triggeredAt).length}</span>
              )}
            </button>

            <button
              type="button"
              onClick={() => setShowOptionalApis(true)}
              className="p-1.5 rounded border border-[var(--dc-border)] dc-subpanel text-slate-600 dark:text-slate-300 hover:text-sky-400 transition-colors"
              aria-label="Optional APIs"
              title="Optional APIs & Upgrades"
            >
              <KeyRound className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              onClick={() => setDarkMode((d) => !d)}
              className="p-1.5 rounded border border-[var(--dc-border)] dc-subpanel text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white transition-colors"
              aria-label="Toggle color theme"
              title={darkMode ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
            >
              {darkMode ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
            </button>

            <button
              type="button"
              onClick={() => fetchSnapshot(true)}
              disabled={manualLoading}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded bg-sky-600 hover:bg-sky-500 text-white transition-colors disabled:opacity-60 whitespace-nowrap shrink-0"
              title="Force Sync Snapshot"
            >
              <RefreshCw className={`w-3 h-3 ${manualLoading ? 'animate-spin' : ''}`} />
              <span className="hidden sm:inline">{manualLoading ? 'Syncing' : 'Sync'}</span>
            </button>

            {authUser ? (
              <div className="flex items-center gap-1 pl-1 border-l border-[var(--dc-border)]">
                <button
                  type="button"
                  onClick={() => {
                    setActiveTab('settings');
                    setSettingsSubTab('memory');
                  }}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded border border-emerald-500/40 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-400 text-[11px] font-mono max-w-[148px] truncate transition-colors"
                  title={`${authUser.email || authUser.uid}${cloudLoading ? ' · Syncing...' : cloudSyncedAt ? ` · Synced ${formatZoneStamp(cloudSyncedAt, timezone)}` : ''}`}
                >
                  <Cloud className={`w-3 h-3 shrink-0 ${cloudLoading ? 'animate-pulse' : ''}`} />
                  <span className="truncate">
                    {cloudLoading ? 'Syncing...' : authUser.displayName || authUser.email?.split('@')[0] || 'Synced'}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleGoogleSignOut()}
                  disabled={authBusy}
                  className="p-1.5 rounded border border-[var(--dc-border)] dc-subpanel text-slate-400 hover:text-rose-400 transition-colors"
                  title="Sign out of Cloud Sync"
                >
                  <LogOut className="w-3 h-3" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => void handleGoogleSignIn()}
                disabled={authBusy}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-sky-500/50 bg-sky-500/10 hover:bg-sky-500/20 text-sky-400 text-[11px] font-medium whitespace-nowrap shrink-0 disabled:opacity-50"
                title="Sign in with Google to sync drawings, settings, paper sessions, layouts & backtests"
              >
                <CloudOff className="w-3 h-3" />
                <span>{authBusy ? 'Signing In...' : 'Cloud Sync'}</span>
              </button>
            )}

            {showAlertPanel && (
              <div className="absolute right-0 top-9 z-40 w-96 dc-panel p-3 shadow-xl space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-200">Multi-Symbol Price Alerts</span>
                  <button type="button" onClick={() => setShowAlertPanel(false)} className="text-slate-400 hover:text-white">
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
                <div className="flex items-center gap-1.5">
                  <select
                    value={alertSymbolInput}
                    onChange={(e) => {
                      const sym = e.target.value;
                      setAlertSymbolInput(sym);
                      const knownPx =
                        (sym === selectedSymbol ? mappedSpot : 0) ||
                        snapshot?.spots_by_symbol?.[sym]?.price ||
                        quotesBySymbol[sym]?.price ||
                        0;
                      if (knownPx > 0) setAlertTargetInput(knownPx.toFixed(2));
                    }}
                    className="px-1.5 py-1 rounded border border-[var(--dc-border)] bg-white dark:bg-[#10141c] text-[11px] font-mono text-slate-200 max-w-[82px]"
                  >
                    {MARKET_CATALOG.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.id}
                      </option>
                    ))}
                  </select>
                  <select
                    value={alertDirectionInput}
                    onChange={(e) => setAlertDirectionInput(e.target.value as 'ABOVE' | 'BELOW')}
                    className="px-1.5 py-1 rounded border border-[var(--dc-border)] bg-white dark:bg-[#10141c] text-[11px] font-mono text-slate-200"
                  >
                    <option value="ABOVE">Above</option>
                    <option value="BELOW">Below</option>
                  </select>
                  <input
                    type="number"
                    step="0.25"
                    value={alertTargetInput}
                    onChange={(e) => setAlertTargetInput(e.target.value)}
                    placeholder={
                      ((alertSymbolInput === selectedSymbol ? mappedSpot : 0) ||
                        snapshot?.spots_by_symbol?.[alertSymbolInput]?.price ||
                        quotesBySymbol[alertSymbolInput]?.price ||
                        0) > 0
                        ? (
                            (alertSymbolInput === selectedSymbol ? mappedSpot : 0) ||
                            snapshot?.spots_by_symbol?.[alertSymbolInput]?.price ||
                            quotesBySymbol[alertSymbolInput]?.price ||
                            0
                          ).toFixed(2)
                        : 'Target Price'
                    }
                    className="flex-1 min-w-0 px-2 py-1 rounded border border-[var(--dc-border)] bg-white dark:bg-[#10141c] text-[11px] font-mono text-slate-200"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      const px = Number(alertTargetInput);
                      if (!Number.isFinite(px) || px <= 0) return;
                      setPriceAlerts((prev) => [
                        { id: `${Date.now()}`, symbol: alertSymbolInput, targetPrice: px, direction: alertDirectionInput },
                        ...prev,
                      ]);
                      setAlertTargetInput('');
                    }}
                    className="p-1.5 rounded bg-sky-600 hover:bg-sky-500 text-white"
                    title="Add Alert"
                  >
                    <Plus className="w-3.5 h-3.5" />
                  </button>
                </div>
                <div className="max-h-40 overflow-y-auto space-y-1 text-[11px] font-mono">
                  {priceAlerts.length === 0 ? (
                    <div className="text-slate-500 py-2 text-center font-sans">No price alerts configured.</div>
                  ) : (
                    priceAlerts.map((a) => (
                      <div key={a.id} className="flex items-center justify-between px-2 py-1 rounded dc-subpanel">
                        <span className={a.triggeredAt ? 'text-slate-500 line-through' : 'text-slate-200'}>
                          {a.symbol} {a.direction === 'ABOVE' ? '≥' : '≤'} {fmtPrice(a.targetPrice)}
                        </span>
                        <button
                          type="button"
                          onClick={() => setPriceAlerts((prev) => prev.filter((x) => x.id !== a.id))}
                          className="text-rose-400 hover:text-rose-300"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </header>

      {triggeredAlertBanner && (
        <div className="border-b border-amber-500/40 bg-amber-500/15 px-5 py-2 text-xs text-amber-200 flex items-center justify-between gap-3">
          <span className="font-mono">
            PRICE ALERT TRIGGERED: {triggeredAlertBanner.symbol}{' '}
            {triggeredAlertBanner.direction === 'ABOVE' ? 'crossed above' : 'crossed below'}{' '}
            {fmtPrice(triggeredAlertBanner.targetPrice)}
          </span>
          <button
            type="button"
            onClick={() => setTriggeredAlertBanner(null)}
            className="px-2 py-0.5 rounded bg-amber-500/20 hover:bg-amber-500/30 text-amber-100"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Main Viewport */}
      <main
        className={`flex-1 w-full mx-auto px-4 py-4 space-y-4 ${
          activeTab === 'multiscreen' ? 'max-w-[1760px]' : 'max-w-[1440px]'
        }`}
      >
        {errorMsg && (
          <div className="border border-rose-500/40 bg-rose-500/10 rounded-lg px-4 py-2.5 text-xs text-rose-400 flex items-center justify-between gap-4">
            <span>Snapshot error: {errorMsg}</span>
            <button
              type="button"
              onClick={() => fetchSnapshot(true)}
              className="font-medium underline hover:no-underline whitespace-nowrap shrink-0"
            >
              Retry
            </button>
          </div>
        )}

        {cloudError && (
          <div className="border border-amber-500/40 bg-amber-500/10 rounded-lg px-4 py-2 text-xs text-amber-300 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <span>Cloud sync notice: {cloudError}</span>
              {cloudError.toLowerCase().includes('authorized') && (
                <a
                  href="https://console.firebase.google.com/project/gen-lang-client-0685288972/authentication/settings"
                  target="_blank"
                  rel="noreferrer"
                  className="underline font-semibold text-amber-200 hover:text-white whitespace-nowrap"
                >
                  Open Firebase Authorized Domains →
                </a>
              )}
            </div>
            <button type="button" onClick={() => setCloudError('')} className="underline">
              Dismiss
            </button>
          </div>
        )}

        {/* ==================== MAIN TAB 1: REAL-TIME DATA ==================== */}
        {activeTab === 'realtime' && (
          <div className="space-y-4">
            {/* SUB-TAB 1A: REAL-TIME LIVE CHART */}
            {realtimeSubTab === 'superchart' && (
              <OrderflowView
                symbol={selectedSymbol}
                orderflowAvailable={snapshot?.market_labels?.orderflow_available ?? true}
                orderflow={
                  snapshot?.orderflow || EMPTY_SNAPSHOT_ORDERFLOW
                }
                imbalances={orderflowImbalances}
                absorptions={orderflowAbsorptions}
                autoRefresh={autoRefresh}
                gexLevels={snapshot?.gex_levels_top || EMPTY_ARRAY}
                gexKeyLevels={snapshot?.gex_key_levels || EMPTY_ARRAY}
                overallConfidencePct={snapshot?.dealer_exposure.gex_overall_confidence_pct}
                gexSurface={snapshot?.gex_surface || EMPTY_ARRAY}
                spotPrice={mappedSpot}
                callWallNq={snapshot?.dealer_exposure.call_wall_nq ?? null}
                putWallNq={snapshot?.dealer_exposure.put_wall_nq ?? null}
                gammaFlipNq={snapshot?.dealer_exposure.gamma_flip_nq ?? null}
                priceTrail={snapshot?.price_trail}
                netGex={snapshot?.dealer_exposure.net_gex ?? null}
                netDex={snapshot?.dealer_exposure.net_dex ?? null}
                domAnomalies={snapshot?.orderflow?.dom_anomalies || EMPTY_ARRAY}
                premarketStatic={snapshot?.premarket_static ?? null}
                vixSpot={snapshot?.volatility?.vix ?? 0}
                gexFeedMode={gexFeedMode}
                onGexFeedModeChange={setGexFeedMode}
                gexExpiry={gexExpiry}
                onGexExpiryChange={setGexExpiry}
                dataCoverage={snapshot?.data_coverage}
                compactMode
                pinnedGammaStrikes={pinnedGammaStrikesBySym[selectedSymbol] || EMPTY_ARRAY}
                intradayGexMigration={snapshot?.intraday_gex_migration}
                cloudDrawings={cloudDrawingsBySym[selectedSymbol]}
                cloudFixedVp={cloudFixedVpBySym[selectedSymbol] ?? null}
                onCloudChartStateChange={handleCloudChartStateChange}
                cloudPrefs={cloudPrefs}
                onCloudPrefsChange={handleCloudPrefsChange}
                timezone={timezone}
                onTimezoneChange={setTimezone}
              />
            )}

            {/* SUB-TAB 1B: GEX, DEX & 3D MAP */}
            {realtimeSubTab === 'gex_greeks' &&
              (() => {
                const hasStrikeReplay = Boolean(
                  historicalGexReplay && historicalGexReplay.gex_levels_top.length > 0,
                );
                const correlatedGex = resolveActiveGexView(snapshot, gexFeedMode);
                const activeMappedSpot =
                  historicalGexReplay && historicalGexReplay.spot > 0 ? historicalGexReplay.spot : mappedSpot;
                const activeVix =
                  historicalGexReplay && historicalGexReplay.vix > 0 ? historicalGexReplay.vix : snapshot?.volatility.vix;
                const activeIv =
                  historicalGexReplay && historicalGexReplay.vxn_proxy > 0
                    ? historicalGexReplay.vxn_proxy
                    : snapshot?.volatility.vxn_proxy;
                const activeEm =
                  historicalGexReplay && historicalGexReplay.em_1sd > 0
                    ? historicalGexReplay.em_1sd
                    : snapshot?.volatility.expected_move?.primary_em;
                const activeLo1Sd =
                  historicalGexReplay && historicalGexReplay.lower_1sd > 0
                    ? historicalGexReplay.lower_1sd
                    : snapshot?.volatility.expected_move?.lower_1sd;
                const activeHi1Sd =
                  historicalGexReplay && historicalGexReplay.upper_1sd > 0
                    ? historicalGexReplay.upper_1sd
                    : snapshot?.volatility.expected_move?.upper_1sd;
                const activeCallWall = hasStrikeReplay
                  ? historicalGexReplay!.call_wall_nq
                  : correlatedGex.callWallNq;
                const activePutWall = hasStrikeReplay
                  ? historicalGexReplay!.put_wall_nq
                  : correlatedGex.putWallNq;
                const activeFlip = hasStrikeReplay
                  ? historicalGexReplay!.gamma_flip_nq
                  : correlatedGex.gammaFlipNq;
                const activeNetGex = hasStrikeReplay
                  ? historicalGexReplay!.net_gex
                  : correlatedGex.netGex;
                const activeNetDex = hasStrikeReplay
                  ? historicalGexReplay!.net_dex
                  : correlatedGex.netDex;
                const activeGexRows = hasStrikeReplay
                  ? historicalGexReplay!.gex_levels_top
                  : correlatedGex.gexLevelsTop;
                const activeGexSurface =
                  hasStrikeReplay && historicalGexReplay!.gex_surface.length > 0
                    ? historicalGexReplay!.gex_surface
                    : correlatedGex.gexSurface;
                const activeFeedBadge = hasStrikeReplay ? 'HISTORICAL REPLAY' : correlatedGex.feedBadge;

                return (
                  <div className="space-y-4">
                    {historicalGexReplay && (
                      <div className="border border-purple-500/40 bg-purple-500/10 rounded-lg px-4 py-2.5 text-xs flex flex-wrap items-center justify-between gap-3">
                        <div className="flex flex-wrap items-center gap-3 font-mono tabular-nums">
                          <span className="font-semibold text-purple-300">
                            HISTORICAL TIME-TRAVEL ·{' '}
                            {formatZoneStamp(
                              Date.parse(historicalGexReplay.resolved_iso) || historicalGexReplay.requested_ts,
                              timezone,
                            )}
                          </span>
                          <span className="text-slate-300">{historicalGexReplay.source_label}</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => setHistoricalGexReplay(null)}
                          className="px-2.5 py-1 rounded bg-purple-600 hover:bg-purple-500 text-white text-[11px] font-medium whitespace-nowrap shrink-0"
                        >
                          Back to Live GEX
                        </button>
                      </div>
                    )}

                    {/* Clean 8-Cell Exposure Ribbon */}
                    <section className="dc-panel grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 divide-y sm:divide-y-0 sm:divide-x divide-[var(--dc-border)] overflow-hidden">
                      {[
                        {
                          label: snapshot?.market_labels?.future || `${selectedSymbol} Price`,
                          val: fmtPrice(activeMappedSpot),
                          sub: historicalGexReplay ? historicalGexReplay.source_label : snapshot?.spots.NQ.source || '—',
                          tone: historicalGexReplay ? 'text-purple-400' : 'text-sky-400',
                        },
                        {
                          label: snapshot?.market_labels?.spot || 'Index Spot',
                          val: fmtPrice(snapshot?.spots.NDX.price),
                          sub: `${snapshot?.market_labels?.etf || 'ETF'} ${fmtPrice(snapshot?.spots.QQQ.price)}`,
                          tone: 'text-slate-900 dark:text-slate-100',
                        },
                        {
                          label: 'VIX / 30d IV',
                          val: `${activeVix ? activeVix.toFixed(2) : '—'} / ${activeIv ? activeIv.toFixed(1) : '—'}%`,
                          sub: `Basis ${snapshot ? `${snapshot.basis.basis >= 0 ? '+' : ''}${snapshot.basis.basis.toFixed(2)}` : '—'}`,
                          tone: 'text-amber-400',
                        },
                        {
                          label: '1-SD / 2-SD EM',
                          val: activeEm ? `±${activeEm.toFixed(2)}` : '—',
                          sub: snapshot?.volatility?.expected_move?.lower_2sd
                            ? `2σ ${fmtPrice(snapshot.volatility.expected_move.lower_2sd)} – ${fmtPrice(snapshot.volatility.expected_move.upper_2sd)}`
                            : activeLo1Sd
                              ? `${fmtPrice(activeLo1Sd)} – ${fmtPrice(activeHi1Sd)}`
                              : '—',
                          tone: 'text-slate-900 dark:text-slate-100',
                        },
                        {
                          label: `${selectedSymbol} Call Wall`,
                          val: fmtPrice(activeCallWall),
                          sub: hasStrikeReplay
                            ? `${snapshot?.dealer_exposure.underlying || 'OPT'} ${activeCallWall ?? '—'}`
                            : `${cwLevel?.confidence_pct ?? snapshot?.dealer_exposure.cw_confidence_pct ?? 0}% acc`,
                          tone: 'text-emerald-400',
                        },
                        {
                          label: `${selectedSymbol} Gamma Flip`,
                          val: fmtPrice(activeFlip),
                          sub: hasStrikeReplay
                            ? `${snapshot?.dealer_exposure.underlying || 'OPT'} ${activeFlip ?? '—'}`
                            : `${flipLevel?.confidence_pct ?? snapshot?.dealer_exposure.flip_confidence_pct ?? 0}% acc`,
                          tone: 'text-amber-400',
                        },
                        {
                          label: `${selectedSymbol} Put Wall`,
                          val: fmtPrice(activePutWall),
                          sub: hasStrikeReplay
                            ? `${snapshot?.dealer_exposure.underlying || 'OPT'} ${activePutWall ?? '—'}`
                            : `${pwLevel?.confidence_pct ?? snapshot?.dealer_exposure.pw_confidence_pct ?? 0}% acc`,
                          tone: 'text-rose-400',
                        },
                        {
                          label: 'Net GEX / DEX',
                          val:
                            activeNetGex !== null && activeNetGex !== undefined
                              ? `${activeNetGex >= 0 ? '+' : ''}${(activeNetGex / 1_000_000).toFixed(1)}M`
                              : '—',
                          sub: `DEX ${
                            activeNetDex !== null && activeNetDex !== undefined
                              ? `${activeNetDex >= 0 ? '+' : ''}${(activeNetDex / 1_000_000).toFixed(1)}M`
                              : '—'
                          }`,
                          tone: (activeNetGex ?? 0) >= 0 ? 'text-emerald-400' : 'text-rose-400',
                        },
                      ].map((cell) => (
                        <div key={cell.label} className="px-3 py-2.5 min-w-0">
                          <div className="text-[10px] text-slate-500 dark:text-slate-400 truncate">{cell.label}</div>
                          <div className={`text-xs font-semibold mt-0.5 font-mono tabular-nums truncate ${cell.tone}`}>
                            {cell.val}
                          </div>
                          <div
                            className="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5 truncate font-mono tabular-nums"
                            title={cell.sub}
                          >
                            {cell.sub}
                          </div>
                        </div>
                      ))}
                    </section>

                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {!hasStrikeReplay && (
                          <div className="flex items-center gap-0.5 p-0.5 dc-subpanel border border-[var(--dc-border)] rounded mr-1">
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
                                onClick={() => setGexFeedMode(opt.id)}
                                className={`px-2 py-1 text-[11px] font-mono rounded transition-colors whitespace-nowrap ${
                                  gexFeedMode === opt.id
                                    ? opt.id === 'static'
                                      ? 'bg-amber-500/20 text-amber-300 font-semibold'
                                      : opt.id === 'both'
                                        ? 'bg-violet-500/20 text-violet-300 font-semibold'
                                        : 'bg-sky-500/20 text-sky-300 font-semibold'
                                    : 'text-slate-400 hover:text-slate-200'
                                }`}
                              >
                                {opt.label}
                              </button>
                            ))}
                          </div>
                        )}
                        {!hasStrikeReplay && (
                          <div className="flex items-center gap-0.5 p-0.5 dc-subpanel border border-[var(--dc-border)] rounded mr-1">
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
                                onClick={() => setGexExpiry(exp.id)}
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
                        {[
                          { id: 'histgex', label: 'Historical GEX & Vol', active: showHistGex, toggle: () => setShowHistGex((v) => !v) },
                          { id: '3d', label: '3D GEX Map', active: show3dGex, toggle: () => setShow3dGex((v) => !v) },
                          { id: 'split', label: 'GEX & DEX Profile', active: showGexSplit, toggle: () => setShowGexSplit((v) => !v) },
                          { id: 'migration', label: 'Wall Migration', active: showMigration, toggle: () => setShowMigration((v) => !v) },
                          { id: 'vix', label: 'VIX Correlation', active: showVixCorr, toggle: () => setShowVixCorr((v) => !v) },
                          { id: 'chain', label: 'Options Chain', active: showChain, toggle: () => setShowChain((v) => !v) },
                        ].map((mod) => (
                          <button
                            key={mod.id}
                            type="button"
                            onClick={mod.toggle}
                            className={`px-2.5 py-1.5 text-xs font-medium rounded border transition-colors whitespace-nowrap shrink-0 ${
                              mod.active
                                ? 'border-sky-500/60 bg-sky-500/15 text-sky-400'
                                : 'border-[var(--dc-border)] dc-panel text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                            }`}
                          >
                            {mod.label}
                          </button>
                        ))}
                      </div>

                      <span className="text-xs text-slate-500 dark:text-slate-400 font-mono">
                        {selectedSymbol} · {activeFeedBadge} · {gexExpiry.toUpperCase()} · {activeGexSurface.length} 3D Nodes
                      </span>
                    </div>

                    {showHistGex && (
                      <HistoricalGexPanel
                        symbol={selectedSymbol}
                        activeReplay={historicalGexReplay}
                        onSelectReplay={setHistoricalGexReplay}
                        timezone={timezone}
                      />
                    )}

                    {show3dGex && (
                      <GexHeatmap3D
                        surface={activeGexSurface}
                        nqSpot={activeMappedSpot}
                        callWallNq={activeCallWall}
                        putWallNq={activePutWall}
                        gammaFlipNq={activeFlip}
                        symbolLabel={hasStrikeReplay ? `${selectedSymbol} (REPLAY)` : selectedSymbol}
                        priceTrail={hasStrikeReplay ? undefined : snapshot?.price_trail}
                        netGex={activeNetGex}
                        netDex={activeNetDex}
                        vixSpot={activeVix ?? null}
                        feedModeBadge={activeFeedBadge}
                        feedReason={hasStrikeReplay ? historicalGexReplay?.source_label : correlatedGex.reasonSummary}
                      />
                    )}

                    {showGexSplit && (
                      <GexProfileChart
                        rows={activeGexRows}
                        nqSpot={activeMappedSpot}
                        callWallNq={activeCallWall}
                        putWallNq={activePutWall}
                        gammaFlipNq={activeFlip}
                        chain={hasStrikeReplay ? [] : snapshot?.chain_sample || []}
                        underlyingSpot={hasStrikeReplay ? activeMappedSpot : underlyingSpot}
                        symbolLabel={hasStrikeReplay ? `${selectedSymbol} (REPLAY)` : selectedSymbol}
                        feedModeBadge={activeFeedBadge}
                      />
                    )}

                    {showMigration && <GexMigrationTracker symbol={selectedSymbol} />}

                    {showVixCorr && (
                      <VixCorrelationChart
                        symbol={selectedSymbol}
                        liveAssetPrice={mappedSpot}
                        liveVix={snapshot?.volatility.vix || 0}
                        liveAssetIvPct={snapshot?.volatility.vxn_proxy || 0}
                      />
                    )}

                    {showChain && (
                      <OptionsChainMatrix
                        chain={snapshot?.chain_sample || []}
                        underlying={snapshot?.dealer_exposure.underlying || 'QQQ'}
                        symbolLabel={selectedSymbol}
                        underlyingSpot={underlyingSpot}
                        mappedSpot={mappedSpot}
                        ratio={snapshot?.basis.ratio || 1}
                        basis={snapshot?.basis.basis || 0}
                      />
                    )}
                  </div>
                );
              })()}
          </div>
        )}

        {/* ==================== MAIN TAB 2: GREEKS ==================== */}
        {activeTab === 'greeks' && (
          <GreeksWorkspace
            symbol={selectedSymbol}
            snapshot={snapshot}
            timezone={timezone}
            gexFeedMode={gexFeedMode}
            onGexFeedModeChange={setGexFeedMode}
            gexExpiry={gexExpiry}
            onGexExpiryChange={setGexExpiry}
            pinnedStrikes={pinnedGammaStrikesBySym[selectedSymbol] || EMPTY_ARRAY}
            onTogglePinStrike={handleTogglePinGammaStrike}
            onClearPinnedStrikes={handleClearPinnedGammaStrikes}
            cloudPrefs={cloudPrefs}
            onCloudPrefsChange={handleCloudPrefsChange}
          />
        )}

        {/* ==================== MAIN TAB 3: MULTI-SCREEN ==================== */}
        {activeTab === 'multiscreen' && (
          <MultiWorkspaceGrid
            autoRefresh={autoRefresh}
            defaultSymbol={selectedSymbol}
            timezone={timezone}
            onTimezoneChange={setTimezone}
            cloudTemplates={cloudMultiTemplates}
            onSaveCloudTemplate={handleSaveMultiTemplateToCloud}
            onDeleteCloudTemplate={handleDeleteMultiTemplateFromCloud}
            pinnedGammaStrikesBySym={pinnedGammaStrikesBySym}
            cloudDrawingsBySym={cloudDrawingsBySym}
            cloudFixedVpBySym={cloudFixedVpBySym}
            onCloudChartStateChange={handleCloudChartStateChange}
            cloudPrefs={cloudPrefs}
            onCloudPrefsChange={handleCloudPrefsChange}
          />
        )}

        {/* ==================== MAIN TAB 3: PAPERTRADE ==================== */}
        {activeTab === 'papertrade' && (
          <PapertradeWorkspace
            symbol={selectedSymbol}
            snapshot={snapshot}
            autoRefresh={autoRefresh}
            onSymbolChange={setSelectedSymbol}
            timezone={timezone}
            onTimezoneChange={setTimezone}
            cloudSessions={cloudPaperSessions}
            onSyncSessionToCloud={handleSyncPaperSessionToCloud}
            onDeleteSessionFromCloud={handleDeletePaperSessionFromCloud}
            cloudDrawingsBySym={cloudDrawingsBySym}
            cloudFixedVpBySym={cloudFixedVpBySym}
            onCloudChartStateChange={handleCloudChartStateChange}
            cloudPrefs={cloudPrefs}
            onCloudPrefsChange={handleCloudPrefsChange}
          />
        )}

        {/* ==================== MAIN TAB 4: BACKTESTING ==================== */}
        {activeTab === 'backtesting' && (
          <BacktestingWorkspace
            symbol={selectedSymbol}
            onSymbolChange={setSelectedSymbol}
            onOpenAiSettings={() => {
              setActiveTab('settings');
              setSettingsSubTab('ai');
            }}
            timezone={timezone}
            onTimezoneChange={setTimezone}
            cloudRuns={cloudBacktestRuns}
            onSaveRunToCloud={handleSaveBacktestRunToCloud}
            onDeleteRunFromCloud={handleDeleteBacktestRunFromCloud}
            cloudDrawingsBySym={cloudDrawingsBySym}
            cloudFixedVpBySym={cloudFixedVpBySym}
            onCloudChartStateChange={handleCloudChartStateChange}
            cloudPrefs={cloudPrefs}
            onCloudPrefsChange={handleCloudPrefsChange}
          />
        )}

        {/* ==================== MAIN TAB 5: SETTINGS ==================== */}
        {activeTab === 'settings' && (
          <div className="space-y-4">
            <div className="dc-panel px-4 py-2 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {[
                  { id: 'health' as const, label: 'Feed Health & 1Y Archive' },
                  { id: 'files' as const, label: 'Data Files & Downloads' },
                  { id: 'ai' as const, label: 'AI Providers' },
                  { id: 'memory' as const, label: 'Cloud Sync & Local Storage' },
                ].map((sub) => (
                  <button
                    key={sub.id}
                    type="button"
                    onClick={() => setSettingsSubTab(sub.id)}
                    className={`px-3 py-1.5 rounded text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                      settingsSubTab === sub.id
                        ? 'bg-sky-600 text-white shadow-sm'
                        : 'dc-subpanel text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                    }`}
                  >
                    {sub.label}
                  </button>
                ))}
              </div>
              <span className="text-[11px] font-mono text-slate-400">
                {authUser ? `Cloud Sync Active: ${authUser.email}` : 'Local Browser Storage Mode'}
              </span>
            </div>

            {settingsSubTab === 'health' && (
              <div className="space-y-5">
                {snapshot?.data_coverage && (
                  <section className="dc-panel p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                          Historical Archive Coverage &amp; Storage ({selectedSymbol})
                        </h3>
                        <p className="text-xs text-slate-500 dark:text-slate-400">
                          Live zero-key feeds active across Orderflow, Candles, Cboe Vol, Deribit Options, and GEX Vault.
                        </p>
                      </div>
                      <div className="flex items-center gap-3">
                        {archiveSyncNote && <span className="text-xs font-mono text-emerald-400">{archiveSyncNote}</span>}
                        <button
                          type="button"
                          disabled={archiveSyncing}
                          onClick={() => void handleSync1YArchive()}
                          className="px-3 py-1.5 rounded bg-sky-600 hover:bg-sky-500 text-white text-xs font-medium disabled:opacity-50"
                        >
                          {archiveSyncing ? 'Syncing 1Y...' : `Sync 1Y ${selectedSymbol} Archive`}
                        </button>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 divide-y sm:divide-y-0 sm:divide-x divide-[var(--dc-border)] border border-[var(--dc-border)] rounded-lg overflow-hidden text-xs">
                      <div className="p-3">
                        <div className="text-[10px] uppercase tracking-wider text-slate-500">Orderflow Ticks</div>
                        <div className="font-mono font-semibold text-slate-100 mt-1">
                          {snapshot.data_coverage.orderflow_ticks.count.toLocaleString()} ticks
                        </div>
                        <div className="text-[10px] text-slate-400 font-mono mt-0.5">
                          {snapshot.data_coverage.orderflow_ticks.archive_note}
                        </div>
                      </div>
                      <div className="p-3">
                        <div className="text-[10px] uppercase tracking-wider text-slate-500">Candle Archive</div>
                        <div className="font-mono font-semibold text-sky-400 mt-1">
                          {snapshot.data_coverage.candles.cached_bars_total.toLocaleString()} cached bars
                        </div>
                        <div className="text-[10px] text-slate-400 font-mono mt-0.5">
                          {snapshot.data_coverage.candles.horizon_note}
                        </div>
                      </div>
                      <div className="p-3">
                        <div className="text-[10px] uppercase tracking-wider text-slate-500">GEX Depth &amp; Vault</div>
                        <div className="font-mono font-semibold text-emerald-400 mt-1">
                          {snapshot.data_coverage.gex.strikes} strikes · {(snapshot.data_coverage.gex.vault_snapshots ?? 0).toLocaleString()} vault
                        </div>
                        <div className="text-[10px] text-slate-400 font-mono mt-0.5">
                          {snapshot.data_coverage.gex.vol_archive_note}
                        </div>
                      </div>
                      <div className="p-3">
                        <div className="text-[10px] uppercase tracking-wider text-slate-500">DEX &amp; Greeks Depth</div>
                        <div className="font-mono font-semibold text-cyan-400 mt-1">
                          {snapshot.data_coverage.dex.contracts.toLocaleString()} contracts
                        </div>
                        <div className="text-[10px] text-slate-400 font-mono mt-0.5">
                          {snapshot.data_coverage.dex.mode}
                        </div>
                      </div>
                      <div className="p-3">
                        <div className="text-[10px] uppercase tracking-wider text-slate-500">VIX &amp; Spot Trail</div>
                        <div className="font-mono font-semibold text-amber-400 mt-1">
                          {snapshot.price_trail?.length || 0} trail pts
                        </div>
                        <div className="text-[10px] text-slate-400 font-mono mt-0.5">
                          {snapshot.data_coverage.vix_corr.source}
                        </div>
                      </div>
                    </div>
                  </section>
                )}

                {/* CME Futures Feed Connectors (Zero-Key Public Proxy · NinjaTrader Bridge) */}
                <section className="dc-panel p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                        CME Futures Feed Connectors
                      </h3>
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        Runs zero-key live CME Globex prices + Hyperliquid L2/trades by default, or select an optional NinjaTrader 8 local bridge.
                      </p>
                    </div>
                    <div className="flex items-center gap-2 text-[11px] font-mono">
                      <span className="px-2 py-1 rounded border border-sky-500/40 bg-sky-500/10 text-sky-300">
                        Active Source: {cmeStatus?.effectiveSource || 'loading...'}
                      </span>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                    <div className="p-3 rounded-lg border border-[var(--dc-border)] dc-subpanel space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-slate-200">Zero-Key Live CME + L2 Orderflow</span>
                        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400">
                          ACTIVE
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-400 font-mono truncate">
                        {cmeStatus?.fallback.detail || 'CME Globex + Hyperliquid L2 depth + Binance BTCUSDT'}
                      </div>
                    </div>

                    <div className="p-3 rounded-lg border border-[var(--dc-border)] dc-subpanel space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-slate-200">NinjaTrader Bridge</span>
                        <span
                          className={`text-[10px] font-mono px-1.5 py-0.5 rounded ${
                            cmeStatus?.ninjatrader.connected
                              ? 'bg-emerald-500/15 text-emerald-400'
                              : 'bg-slate-700/60 text-slate-400'
                          }`}
                        >
                          {cmeStatus?.ninjatrader.connected ? 'INGESTING' : 'STANDBY'}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-400 font-mono truncate">
                        {cmeStatus?.ninjatrader.detail || 'POST /api/feeds/ninjatrader-ingest'}
                      </div>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs">
                    <label className="space-y-1">
                      <span className="text-[10px] uppercase tracking-wider text-slate-400">Priority Adapter</span>
                      <select
                        value={cmeAdapter}
                        onChange={(e) => setCmeAdapter(e.target.value as CmeFeedAdapterId)}
                        className="w-full px-2.5 py-1.5 rounded border border-[var(--dc-border)] bg-white dark:bg-[#10141c] font-mono text-slate-200"
                      >
                        <option value="auto">Auto (Best Available)</option>
                        <option value="ninjatrader">NinjaTrader Bridge</option>
                        <option value="hyperliquid">Zero-Key Public Feed</option>
                      </select>
                    </label>

                    <label className="space-y-1">
                      <span className="text-[10px] uppercase tracking-wider text-slate-400">NinjaTrader Host</span>
                      <input
                        type="text"
                        value={cmeNtHost}
                        onChange={(e) => setCmeNtHost(e.target.value)}
                        placeholder="127.0.0.1"
                        className="w-full px-2.5 py-1.5 rounded border border-[var(--dc-border)] bg-white dark:bg-[#10141c] font-mono text-slate-200"
                      />
                    </label>

                    <label className="space-y-1">
                      <span className="text-[10px] uppercase tracking-wider text-slate-400">NinjaTrader Port</span>
                      <input
                        type="number"
                        value={cmeNtPort}
                        onChange={(e) => setCmeNtPort(e.target.value)}
                        placeholder="36900"
                        className="w-full px-2.5 py-1.5 rounded border border-[var(--dc-border)] bg-white dark:bg-[#10141c] font-mono text-slate-200"
                      />
                    </label>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <span className="text-[11px] font-mono text-slate-400">
                      {cmeNote || cmeStatus?.fallback.detail || 'Fallback: Public Yahoo / Hyperliquid / Binance zero-key stream'}
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={cmeBusy}
                        onClick={() => void handleProbeCmeFeed()}
                        className="px-3 py-1.5 rounded border border-[var(--dc-border)] dc-subpanel hover:text-white text-xs font-medium disabled:opacity-50"
                      >
                        Check Status
                      </button>
                      <button
                        type="button"
                        disabled={cmeBusy}
                        onClick={() => void handleSaveCmeConfig()}
                        className="px-3 py-1.5 rounded bg-sky-600 hover:bg-sky-500 text-white text-xs font-medium disabled:opacity-50"
                      >
                        Save CME Config
                      </button>
                    </div>
                  </div>
                </section>

                {/* #109 Live Feed Telemetry Card */}
                {(() => {
                  const telemetry = snapshot?.feed_telemetry || [];
                  const latest = telemetry[telemetry.length - 1];
                  const avgRtt = telemetry.length
                    ? telemetry.reduce((s, p) => s + p.rtt_ms, 0) / telemetry.length
                    : 0;
                  const maxRtt = telemetry.length ? Math.max(...telemetry.map((p) => p.rtt_ms), 25) : 100;
                  const totalReconn = telemetry.reduce((s, p) => Math.max(s, p.reconnects), 0);
                  const pts = telemetry
                    .slice(-60)
                    .map((p, idx, arr) => {
                      const x = 6 + (idx / Math.max(arr.length - 1, 1)) * 468;
                      const y = 52 - Math.min(1, p.rtt_ms / Math.max(maxRtt, 1)) * 44;
                      return `${x.toFixed(1)},${y.toFixed(1)}`;
                    })
                    .join(' ');
                  return (
                    <section className="dc-panel p-4 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                            Live Feed Telemetry (60m Stream Quality)
                          </h3>
                          <p className="text-xs text-slate-500 dark:text-slate-400">
                            Server-measured feed RTT latency, jitter variance, and upstream WebSocket reconnect counter.
                          </p>
                        </div>
                        <div className="flex items-center gap-4 text-xs font-mono tabular-nums">
                          <span>
                            RTT <strong className="text-emerald-400">{latest ? `${latest.rtt_ms.toFixed(1)} ms` : '—'}</strong>
                          </span>
                          <span>
                            Avg <strong className="text-sky-400">{avgRtt > 0 ? `${avgRtt.toFixed(1)} ms` : '—'}</strong>
                          </span>
                          <span>
                            Jitter <strong className="text-amber-300">{latest ? `${latest.jitter_ms.toFixed(1)} ms` : '—'}</strong>
                          </span>
                          <span>
                            Reconnects <strong className={totalReconn > 0 ? 'text-rose-400' : 'text-slate-200'}>{totalReconn}</strong>
                          </span>
                        </div>
                      </div>
                      <div className="border border-[var(--dc-border)] rounded bg-[#0b0e14] p-2">
                        {telemetry.length > 1 ? (
                          <svg viewBox="0 0 480 58" className="w-full h-14 overflow-visible">
                            <polyline fill="none" stroke="#10b981" strokeWidth="1.75" points={pts} />
                          </svg>
                        ) : (
                          <div className="py-3 text-center text-[11px] font-mono text-slate-500">
                            Collecting upstream RTT telemetry samples...
                          </div>
                        )}
                      </div>
                    </section>
                  );
                })()}

                {snapshot && (
                  <div className="dc-panel overflow-hidden">
                    <div className="px-4 py-3 border-b border-[var(--dc-border)] flex items-center justify-between">
                      <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Collector Feed Health</h3>
                      <span className="text-xs text-slate-500 dark:text-slate-400 font-mono">
                        {autoRefresh ? 'Streaming WebSocket + Cache' : 'Paused'}
                      </span>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-xs text-left border-collapse">
                        <thead className="bg-slate-100/80 dark:bg-[#151b26] text-slate-500 dark:text-slate-400 border-b border-[var(--dc-border)]">
                          <tr>
                            <th className="py-2 px-4 font-medium">Feed</th>
                            <th className="py-2 px-4 font-medium">Detail</th>
                            <th className="py-2 px-4 font-medium">State</th>
                            <th className="py-2 px-4 font-medium text-right">Records</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-200/70 dark:divide-[#1e2636] font-mono tabular-nums">
                          {Object.entries(snapshot.feed_health).map(([name, info]) => (
                            <tr key={name}>
                              <td className="py-2 px-4 text-slate-800 dark:text-slate-200 font-medium">{name}</td>
                              <td className="py-2 px-4 text-slate-500 dark:text-slate-400 font-sans">{info.detail}</td>
                              <td
                                className={`py-2 px-4 font-medium ${
                                  info.status === 'ok' ? 'text-emerald-400' : 'text-rose-400'
                                }`}
                              >
                                {info.status === 'ok' ? 'Active' : 'Error'}
                              </td>
                              <td className="py-2 px-4 text-right text-slate-600 dark:text-slate-300">
                                {info.records.toLocaleString()}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>
            )}

            {settingsSubTab === 'files' && <DataFilesPanel />}

            {settingsSubTab === 'ai' && (
              <div className="space-y-4">
                <section className="dc-panel p-5 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--dc-border)] pb-3">
                    <div className="flex items-center gap-2">
                      <Sparkles className="w-4 h-4 text-sky-400" />
                      <div>
                        <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                          AI Strategy &amp; Review Providers
                        </h3>
                        <p className="text-xs text-slate-500 dark:text-slate-400">
                          Choose which AI model powers PineScript strategy creation and post-backtest trade coaching. Keys are loaded securely on the server via environment variables.
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void refreshAiStatus()}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-[var(--dc-border)] dc-subpanel text-xs text-slate-300 hover:text-white"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>Re-check Status</span>
                    </button>
                  </div>

                  <div className="space-y-2">
                    <label className="text-xs font-medium text-slate-400 flex items-center gap-1.5">
                      <Settings className="w-3.5 h-3.5" />
                      <span>Preferred Active Provider</span>
                    </label>
                    <div className="flex flex-wrap gap-2">
                      {[
                        { id: 'auto', label: 'Auto (first configured)' },
                        { id: 'gemini', label: 'Google Gemini' },
                        { id: 'openai', label: 'OpenAI (GPT)' },
                        { id: 'anthropic', label: 'Anthropic (Claude)' },
                      ].map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => {
                            setAiPreferredProvider(opt.id);
                            try {
                              localStorage.setItem('deepgex_ai_provider_v1', opt.id);
                            } catch {
                              // ignore
                            }
                          }}
                          className={`px-3 py-1.5 rounded border text-xs font-medium transition-colors ${
                            aiPreferredProvider === opt.id
                              ? 'border-sky-500 bg-sky-600 text-white'
                              : 'border-[var(--dc-border)] dc-subpanel text-slate-300 hover:text-white'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    {(aiStatus?.envGuide || [
                      {
                        id: 'gemini',
                        label: 'Google Gemini',
                        envVar: 'GEMINI_API_KEY',
                        modelEnvVar: 'GEMINI_MODEL',
                        defaultModel: 'gemini-2.5-flash',
                        configured: Boolean(aiStatus?.configured?.gemini),
                      },
                      {
                        id: 'openai',
                        label: 'OpenAI (GPT)',
                        envVar: 'OPENAI_API_KEY',
                        modelEnvVar: 'OPENAI_MODEL',
                        defaultModel: 'gpt-4o-mini',
                        configured: Boolean(aiStatus?.configured?.openai),
                      },
                      {
                        id: 'anthropic',
                        label: 'Anthropic (Claude)',
                        envVar: 'ANTHROPIC_API_KEY',
                        modelEnvVar: 'ANTHROPIC_MODEL',
                        defaultModel: 'claude-3-5-sonnet-latest',
                        configured: Boolean(aiStatus?.configured?.anthropic),
                      },
                    ]).map((p) => (
                      <div key={p.id} className="dc-subpanel rounded-lg p-3.5 space-y-2 border border-[var(--dc-border)]">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-slate-100">{p.label}</span>
                          <span
                            className={`text-[10px] font-mono font-semibold px-2 py-0.5 rounded ${
                              p.configured
                                ? 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/40'
                                : 'bg-amber-500/15 text-amber-300 border border-amber-500/40'
                            }`}
                          >
                            {p.configured ? 'CONFIGURED' : 'NOT SET'}
                          </span>
                        </div>
                        <div className="text-[11px] font-mono text-slate-400 space-y-0.5">
                          <div>Key var: <span className="text-sky-400">{p.envVar}</span></div>
                          <div>Model var: <span className="text-slate-300">{p.modelEnvVar}</span></div>
                          <div>Default: {p.defaultModel}</div>
                        </div>
                      </div>
                    ))}
                  </div>

                  <div className="dc-subpanel rounded-lg p-4 border border-[var(--dc-border)] space-y-2 text-xs">
                    <div className="font-semibold text-slate-200">
                      How to add an AI API key securely (local PC or cloud Secrets)
                    </div>
                    <p className="text-slate-400">
                      For security, API keys are never typed or stored in the browser. Add any one (or all three) to your local <span className="font-mono text-slate-200">.env</span> file (then restart the server) or to your hosting Secrets panel:
                    </p>
                    <pre className="p-3 rounded bg-slate-950/80 border border-[var(--dc-border)] font-mono text-[11px] text-emerald-300 overflow-x-auto">{`# Pick one or more providers:
GEMINI_API_KEY="your_gemini_key"
OPENAI_API_KEY="your_openai_key"
ANTHROPIC_API_KEY="your_anthropic_key"

# Optional model overrides:
GEMINI_MODEL="gemini-2.5-flash"
OPENAI_MODEL="gpt-4o-mini"
ANTHROPIC_MODEL="claude-3-5-sonnet-latest"`}</pre>
                  </div>
                </section>
              </div>
            )}

            {settingsSubTab === 'memory' && (
              <div className="space-y-4">
                <section className="dc-panel p-4 flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Google Cloud Sync Account
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Sync chart drawings, Fixed-Range Volume Profiles, workspace preferences, multi-screen layouts, papertrade sessions, and backtest runs across devices.
                    </p>
                  </div>
                  {authUser ? (
                    <div className="flex flex-wrap items-center gap-2.5">
                      <div className="text-xs font-mono text-emerald-400">
                        {authUser.email}
                        {cloudLoading
                          ? ' · Syncing...'
                          : cloudSyncedAt
                            ? ` · Synced ${formatZoneStamp(cloudSyncedAt, timezone)}`
                            : ''}
                      </div>
                      <button
                        type="button"
                        disabled={cloudLoading}
                        onClick={() => void refreshCloudSync(authUser)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-sky-500/40 bg-sky-500/10 text-sky-300 text-xs font-medium hover:bg-sky-500/20 disabled:opacity-50"
                      >
                        <RefreshCw className={`w-3 h-3 ${cloudLoading ? 'animate-spin' : ''}`} />
                        <span>{cloudLoading ? 'Syncing...' : 'Retry Sync'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleGoogleSignOut()}
                        className="px-3 py-1.5 rounded border border-rose-500/40 bg-rose-500/10 text-rose-300 text-xs font-medium hover:bg-rose-500/20"
                      >
                        Sign Out
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void handleGoogleSignIn()}
                      className="px-3.5 py-1.5 rounded bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold"
                    >
                      Sign In with Google
                    </button>
                  )}
                </section>

                {/* Browser Memory & Cache Manager (IndexedDB + localStorage) */}
                <section className="dc-panel p-4 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                        Browser Memory &amp; Cache Manager
                      </h3>
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        Inspect cached candle archives (IndexedDB) and saved sessions, backtest runs, drawings, and templates (localStorage).
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      {memStatusNote && <span className="text-xs font-mono text-emerald-400">{memStatusNote}</span>}
                      <button
                        type="button"
                        onClick={() => void refreshMemorySummary()}
                        disabled={memLoading}
                        className="px-2.5 py-1 rounded border border-[var(--dc-border)] dc-subpanel text-xs text-slate-300 hover:text-white"
                      >
                        {memLoading ? 'Scanning...' : 'Rescan Memory'}
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                    {/* IndexedDB Candle Archives */}
                    <div className="border border-[var(--dc-border)] rounded-lg overflow-hidden">
                      <div className="px-3.5 py-2.5 bg-slate-100/70 dark:bg-[#131823] border-b border-[var(--dc-border)] flex flex-wrap items-center justify-between gap-2">
                        <div className="text-xs font-semibold text-slate-200">
                          IndexedDB Candle Cache ({idbSummary.length} series · {fmtBytes(idbSummary.reduce((s, r) => s + r.estBytes, 0))})
                        </div>
                        {idbSummary.length > 0 && (
                          confirmPurgeTarget === 'idb' ? (
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={async () => {
                                  await clearAllOrderflowIdb();
                                  setConfirmPurgeTarget(null);
                                  setMemStatusNote('Purged all IndexedDB candle series');
                                  void refreshMemorySummary();
                                }}
                                className="px-2 py-1 rounded bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-medium"
                              >
                                Confirm Purge
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmPurgeTarget(null)}
                                className="px-2 py-1 rounded border border-[var(--dc-border)] text-[11px] text-slate-300"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmPurgeTarget('idb')}
                              className="px-2.5 py-1 rounded border border-rose-500/40 bg-rose-500/10 text-rose-400 hover:bg-rose-500/20 text-[11px] font-medium"
                            >
                              Purge Candle Memory
                            </button>
                          )
                        )}
                      </div>

                      <div className="max-h-60 overflow-y-auto divide-y divide-slate-200/70 dark:divide-slate-800/70 text-xs font-mono">
                        {idbSummary.length === 0 ? (
                          <div className="py-6 text-center text-slate-500 font-sans">No cached candle series in browser IndexedDB.</div>
                        ) : (
                          idbSummary.map((row) => (
                            <div key={row.key} className="px-3.5 py-2 flex items-center justify-between gap-2">
                              <div className="min-w-0">
                                <div className="text-slate-200 font-semibold truncate">
                                  {row.symbol} · {row.timeframe}
                                </div>
                                <div className="text-[10px] text-slate-400">
                                  {row.barCount.toLocaleString()} bars · {fmtBytes(row.estBytes)}
                                </div>
                              </div>
                              <button
                                type="button"
                                onClick={async () => {
                                  await deleteOrderflowSeriesFromIdb(row.key);
                                  setMemStatusNote(`Deleted ${row.symbol} ${row.timeframe} cache`);
                                  void refreshMemorySummary();
                                }}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-rose-500/30 text-rose-400 hover:bg-rose-500/10 text-[11px]"
                              >
                                <Trash2 className="w-3 h-3" />
                                <span>Delete</span>
                              </button>
                            </div>
                          ))
                        )}
                      </div>
                    </div>

                    {/* localStorage Saved State */}
                    <div className="border border-[var(--dc-border)] rounded-lg overflow-hidden">
                      <div className="px-3.5 py-2.5 bg-slate-100/70 dark:bg-[#131823] border-b border-[var(--dc-border)] flex flex-wrap items-center justify-between gap-2">
                        <div className="text-xs font-semibold text-slate-200">
                          Local App Data ({lsSummary.length} stores · {fmtBytes(lsSummary.reduce((s, r) => s + r.estBytes, 0))})
                        </div>
                        {lsSummary.length > 0 && (
                          confirmPurgeTarget === 'ls' ? (
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => {
                                  clearAllDeepGexLocalStorage();
                                  setPriceAlerts([]);
                                  setConfirmPurgeTarget(null);
                                  setMemStatusNote('Purged saved localStorage sessions & drawings');
                                  void refreshMemorySummary();
                                }}
                                className="px-2 py-1 rounded bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-medium"
                              >
                                Confirm Purge
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmPurgeTarget(null)}
                                className="px-2 py-1 rounded border border-[var(--dc-border)] text-[11px] text-slate-300"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmPurgeTarget('ls')}
                              className="px-2.5 py-1 rounded border border-rose-500/40 bg-rose-500/10 text-rose-400 hover:bg-rose-500/20 text-[11px] font-medium"
                            >
                              Purge Local App Data
                            </button>
                          )
                        )}
                      </div>

                      <div className="max-h-60 overflow-y-auto divide-y divide-slate-200/70 dark:divide-slate-800/70 text-xs font-mono">
                        {lsSummary.length === 0 ? (
                          <div className="py-6 text-center text-slate-500 font-sans">No saved localStorage entries found.</div>
                        ) : (
                          lsSummary.map((item) => (
                            <div key={item.key} className="px-3.5 py-2 flex items-center justify-between gap-2">
                              <div className="min-w-0">
                                <div className="text-slate-200 font-medium truncate font-sans">{item.label}</div>
                                <div className="text-[10px] text-slate-400">
                                  {item.category} · {fmtBytes(item.estBytes)}
                                </div>
                              </div>
                              <button
                                type="button"
                                onClick={() => {
                                  deleteLocalStorageCacheKey(item.key);
                                  if (item.key === PRICE_ALERTS_STORAGE_KEY) setPriceAlerts([]);
                                  setMemStatusNote(`Removed ${item.label}`);
                                  void refreshMemorySummary();
                                }}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-rose-500/30 text-rose-400 hover:bg-rose-500/10 text-[11px]"
                              >
                                <Trash2 className="w-3 h-3" />
                                <span>Delete</span>
                              </button>
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                  </div>
                </section>
              </div>
            )}
          </div>
        )}
      </main>
      <OptionalApisModal open={showOptionalApis} onClose={() => setShowOptionalApis(false)} />
    </div>
  );
}

export default function App() {
  return (
    <TerminalErrorBoundary>
      <DeepGexTerminalApp />
    </TerminalErrorBoundary>
  );
}
