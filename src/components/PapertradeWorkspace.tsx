import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
const EMPTY_LIST: never[] = [];
import {
  ArrowLeft,
  MoveVertical,
  Play,
  Plus,
  RotateCcw,
  Settings2,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import type {
  BacktestChartMarker,
  ChartPriceLine,
  ChartTimezone,
  DataCoverageMetadata,
  DrawdownMode,
  GexKeyLevel,
  GexStrikeRow,
  MultiTpLevel,
  OrderflowCandle,
  OrderflowTimeframe,
  PublicSnapshot,
} from '../lib/quantMath';
import { MARKET_CATALOG } from '../lib/marketCatalog';
import { loadOrderflowCandlesFromIdb, mergeCandleSeries, saveOrderflowCandlesToIdb } from '../lib/orderflowStorage';
import { formatZoneStamp, getFuturesSessionDayKey, getTimezoneSuffix } from './chart/chartTimeAndSession';
import { TradeAnalyticsPanel } from './TradeAnalyticsPanel';
import {
  CANDLE_COLORWAYS,
  type CandleColorway,
  type ChartDrawing,
  type ChartPositionZone,
  type FixedVpRange,
  OrderflowFootprintChart,
} from './OrderflowFootprintChart';
import { VerticalDomLadder } from './VerticalDomLadder';
import { guardedFetch } from '../lib/fetchGuard';

const LEGACY_STORAGE_KEY = 'deepgex_papertrade_v1';
const SESSIONS_STORAGE_KEY = 'deepgex_papertrade_sessions_v2';
const PAPER_SETUP_TAGS = ['Untagged', 'Absorption', 'GEX Wall Fade', 'Flip Break', 'DOM Sweep', 'Trend'];

const SYMBOL_MULTIPLIER: Record<string, number> = {
  NQ: 20,
  ES: 50,
  GC: 100,
  BTC: 1,
};

export interface PaperCopyAccount {
  id: string;
  name: string;
  enabled: boolean;
  multiplier: number;
}

export interface PaperPosition {
  id: string;
  symbol: string;
  side: 'LONG' | 'SHORT';
  qty: number;
  initialQty?: number;
  entryPrice: number;
  entryTime: number;
  slPrice: number | null;
  tpPrice: number | null;
  tpLevels?: MultiTpLevel[];
}

export interface PaperLimitOrder {
  id: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  qty: number;
  limitPrice: number;
  slPts: number;
  tpPts: number;
  tp2Pts?: number;
  createdAt: number;
}

export interface PaperClosedTrade {
  id: string;
  symbol: string;
  side: 'LONG' | 'SHORT';
  qty: number;
  entryPrice: number;
  exitPrice: number;
  entryTime: number;
  exitTime: number;
  pnlDollars: number;
  pnlPoints: number;
  commission?: number;
  reason: 'MANUAL' | 'TP' | 'SL' | 'REVERSE' | 'FLATTEN';
  setupTag?: string;
  note?: string;
}

export type SessionAccountMode = 'standard' | 'prop_eval';

export interface PaperSession {
  id: string;
  name: string;
  notes: string;
  createdAt: number;
  updatedAt: number;
  accountMode: SessionAccountMode;
  drawdownMode: DrawdownMode;
  defaultSymbol: string;
  startingBalance: number;
  peakEquity: number;
  eodPeakEquity: number;
  lastEodDayKey: string;
  profitTargetDollars: number;
  maxDrawdownDollars: number;
  dailyKillSwitchEnabled: boolean;
  dailyMaxLossDollars: number;
  copyAccounts: PaperCopyAccount[];
  commissionPerUnit: number;
  defaultQty: number;
  defaultSlPts: number;
  defaultTpPts: number;
  defaultTimeframe: OrderflowTimeframe;
  colorway: CandleColorway;
  cashBalance: number;
  archivedRealizedPnl: number;
  archivedWinCount: number;
  archivedClosedCount: number;
  positions: PaperPosition[];
  pendingOrders: PaperLimitOrder[];
  closedTrades: PaperClosedTrade[];
}

interface SessionDraft {
  id?: string;
  name: string;
  notes: string;
  accountMode: SessionAccountMode;
  drawdownMode: DrawdownMode;
  defaultSymbol: string;
  startingBalance: number;
  profitTargetDollars: number;
  maxDrawdownDollars: number;
  dailyKillSwitchEnabled: boolean;
  dailyMaxLossDollars: number;
  commissionPerUnit: number;
  defaultQty: number;
  defaultSlPts: number;
  defaultTpPts: number;
  defaultTimeframe: OrderflowTimeframe;
  colorway: CandleColorway;
}

const MAX_STORED_CLOSED_TRADES = 300;

function appendClosedTradesCapped(
  existing: PaperClosedTrade[],
  added: PaperClosedTrade[],
  prev: Pick<PaperSession, 'archivedRealizedPnl' | 'archivedWinCount' | 'archivedClosedCount'>,
) {
  const combined = [...added, ...existing];
  if (combined.length <= MAX_STORED_CLOSED_TRADES) {
    return {
      closedTrades: combined,
      archivedRealizedPnl: prev.archivedRealizedPnl || 0,
      archivedWinCount: prev.archivedWinCount || 0,
      archivedClosedCount: prev.archivedClosedCount || 0,
    };
  }
  const kept = combined.slice(0, MAX_STORED_CLOSED_TRADES);
  const overflow = combined.slice(MAX_STORED_CLOSED_TRADES);
  let overflowPnl = 0;
  let overflowWins = 0;
  for (const t of overflow) {
    overflowPnl += t.pnlDollars || 0;
    if (t.pnlDollars > 0) overflowWins += 1;
  }
  return {
    closedTrades: kept,
    archivedRealizedPnl: (prev.archivedRealizedPnl || 0) + overflowPnl,
    archivedWinCount: (prev.archivedWinCount || 0) + overflowWins,
    archivedClosedCount: (prev.archivedClosedCount || 0) + overflow.length,
  };
}

const DEFAULT_COPY_ACCOUNTS: PaperCopyAccount[] = [
  { id: 'copy_1', name: 'Follower #1', enabled: false, multiplier: 1 },
  { id: 'copy_2', name: 'Follower #2', enabled: false, multiplier: 1 },
  { id: 'copy_3', name: 'Follower #3', enabled: false, multiplier: 2 },
];

function makeDefaultSession(overrides?: Partial<PaperSession>): PaperSession {
  const now = Date.now();
  const startBal = overrides?.startingBalance ?? 100_000;
  const cashBal = overrides?.cashBalance ?? startBal;
  const todayEt = getFuturesSessionDayKey(now);
  return {
    id: `sess-${now}-${Math.random().toString(36).slice(2, 7)}`,
    name: 'NY Session — NQ Prop $100k',
    notes: 'Orderflow absorption + GEX wall mean-reversion playbook.',
    createdAt: now,
    updatedAt: now,
    accountMode: 'prop_eval',
    drawdownMode: 'static',
    defaultSymbol: 'NQ',
    startingBalance: startBal,
    peakEquity: Math.max(startBal, cashBal, overrides?.peakEquity ?? startBal),
    eodPeakEquity: Math.max(startBal, cashBal, overrides?.eodPeakEquity ?? startBal),
    lastEodDayKey: overrides?.lastEodDayKey ?? todayEt,
    profitTargetDollars: 6_000,
    maxDrawdownDollars: 3_000,
    dailyKillSwitchEnabled: overrides?.dailyKillSwitchEnabled ?? false,
    dailyMaxLossDollars: overrides?.dailyMaxLossDollars ?? 1_500,
    copyAccounts: Array.isArray(overrides?.copyAccounts) && overrides.copyAccounts.length > 0
      ? overrides.copyAccounts
      : DEFAULT_COPY_ACCOUNTS.map((a) => ({ ...a })),
    commissionPerUnit: 2.5,
    defaultQty: 1,
    defaultSlPts: 20,
    defaultTpPts: 40,
    defaultTimeframe: '1m',
    colorway: 'red_green',
    cashBalance: cashBal,
    archivedRealizedPnl: 0,
    archivedWinCount: 0,
    archivedClosedCount: 0,
    positions: [],
    pendingOrders: [],
    closedTrades: [],
    ...overrides,
  };
}

function loadPaperSessions(): PaperSession[] {
  try {
    const rawV2 = localStorage.getItem(SESSIONS_STORAGE_KEY);
    if (rawV2) {
      const parsed = JSON.parse(rawV2);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.map((s: any) =>
          makeDefaultSession({
            ...s,
            positions: Array.isArray(s.positions) ? s.positions : [],
            pendingOrders: Array.isArray(s.pendingOrders) ? s.pendingOrders : [],
            closedTrades: Array.isArray(s.closedTrades) ? s.closedTrades : [],
          }),
        );
      }
      if (Array.isArray(parsed) && parsed.length === 0) {
        return [];
      }
    }

    // Migrate legacy v1 single account if it had activity
    const rawV1 = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (rawV1) {
      const parsedV1 = JSON.parse(rawV1);
      if (parsedV1 && typeof parsedV1.cashBalance === 'number') {
        const hasActivity =
          parsedV1.cashBalance !== 100_000 ||
          (Array.isArray(parsedV1.positions) && parsedV1.positions.length > 0) ||
          (Array.isArray(parsedV1.pendingOrders) && parsedV1.pendingOrders.length > 0) ||
          (Array.isArray(parsedV1.closedTrades) && parsedV1.closedTrades.length > 0);
        if (hasActivity) {
          return [
            makeDefaultSession({
              name: 'Imported Paper Session',
              notes: 'Migrated automatically from previous account state.',
              cashBalance: parsedV1.cashBalance,
              positions: Array.isArray(parsedV1.positions) ? parsedV1.positions : [],
              pendingOrders: Array.isArray(parsedV1.pendingOrders) ? parsedV1.pendingOrders : [],
              closedTrades: Array.isArray(parsedV1.closedTrades) ? parsedV1.closedTrades : [],
            }),
          ];
        }
      }
    }
  } catch {
    // ignore storage errors
  }
  return [makeDefaultSession()];
}

function fmtMoney(v: number): string {
  const sign = v < 0 ? '-' : v > 0 ? '+' : '';
  return `${sign}$${Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtMoneyCompact(v: number): string {
  const sign = v < 0 ? '-' : v > 0 ? '+' : '';
  return `${sign}$${Math.round(Math.abs(v)).toLocaleString()}`;
}

function fmtCurrency(v: number): string {
  return `$${v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtPrice(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v) || v <= 0) return '—';
  const digits = Math.abs(v) >= 1000 ? 2 : Math.abs(v) >= 10 ? 2 : 4;
  return v.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

interface PapertradeWorkspaceProps {
  symbol: string;
  snapshot: PublicSnapshot | null;
  autoRefresh: boolean;
  onSymbolChange?: (nextSymbol: string) => void;
  cloudSessions?: PaperSession[];
  onSyncSessionToCloud?: (sess: PaperSession) => void;
  onDeleteSessionFromCloud?: (sessionId: string) => void;
  cloudDrawingsBySym?: Record<string, ChartDrawing[]>;
  cloudFixedVpBySym?: Record<string, FixedVpRange | null>;
  onCloudChartStateChange?: (symbol: string, drawings: ChartDrawing[], fixedVp: FixedVpRange | null) => void;
  cloudPrefs?: Record<string, unknown>;
  onCloudPrefsChange?: (prefs: Record<string, unknown>) => void;
  timezone?: ChartTimezone;
  onTimezoneChange?: (tz: ChartTimezone) => void;
}

export function PapertradeWorkspace({
  symbol,
  snapshot,
  autoRefresh,
  onSymbolChange,
  cloudSessions,
  onSyncSessionToCloud,
  onDeleteSessionFromCloud,
  cloudDrawingsBySym,
  cloudFixedVpBySym,
  onCloudChartStateChange,
  cloudPrefs,
  onCloudPrefsChange,
  timezone = 'ET',
  onTimezoneChange,
}: PapertradeWorkspaceProps) {
  const [sessions, setSessions] = useState<PaperSession[]>(() => loadPaperSessions());
  // Always land on the Sessions Lobby first so opening Papertrade never jumps straight to the chart
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);

  // Create / Customize session modal state
  const [modalOpen, setModalOpen] = useState<boolean>(false);
  const [draft, setDraft] = useState<SessionDraft>(() => ({
    name: '',
    notes: '',
    accountMode: 'prop_eval',
    drawdownMode: 'static',
    defaultSymbol: symbol || 'NQ',
    startingBalance: 100_000,
    profitTargetDollars: 6_000,
    maxDrawdownDollars: 3_000,
    dailyKillSwitchEnabled: false,
    dailyMaxLossDollars: 1_500,
    commissionPerUnit: 2.5,
    defaultQty: 1,
    defaultSlPts: 20,
    defaultTpPts: 40,
    defaultTimeframe: '1m',
    colorway: 'red_green',
  }));
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) || null,
    [sessions, activeSessionId],
  );

  // Hydrate cloud sessions when signed in
  const lastCloudSyncUpdatedRef = useRef<Record<string, number>>({});
  useEffect(() => {
    if (!cloudSessions || cloudSessions.length === 0) return;
    setSessions((prev) => {
      const map = new Map(prev.map((s) => [s.id, s]));
      for (const cs of cloudSessions) {
        const local = map.get(cs.id);
        if (!local || (cs.updatedAt || 0) > (local.updatedAt || 0)) {
          map.set(cs.id, makeDefaultSession(cs));
          lastCloudSyncUpdatedRef.current[cs.id] = cs.updatedAt || Date.now();
        }
      }
      return Array.from(map.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    });
  }, [cloudSessions]);

  // Persist sessions immediately to localStorage + debounced Firestore sync
  useEffect(() => {
    try {
      localStorage.setItem(SESSIONS_STORAGE_KEY, JSON.stringify(sessions));
    } catch {
      // ignore quota errors
    }
    if (!onSyncSessionToCloud) return;
    const timer = setTimeout(() => {
      for (const s of sessions) {
        if ((lastCloudSyncUpdatedRef.current[s.id] ?? 0) < (s.updatedAt || 0)) {
          lastCloudSyncUpdatedRef.current[s.id] = s.updatedAt || Date.now();
          onSyncSessionToCloud(s);
        }
      }
    }, 1800);
    return () => clearTimeout(timer);
  }, [sessions, onSyncSessionToCloud]);

  const updateActiveSession = useCallback(
    (updater: (prev: PaperSession) => PaperSession) => {
      if (!activeSessionId) return;
      setSessions((prevList) => {
        let listChanged = false;
        const next = prevList.map((s) => {
          if (s.id !== activeSessionId) return s;
          const updated = updater(s);
          if (updated === s) return s;
          listChanged = true;
          return { ...updated, updatedAt: Date.now() };
        });
        return listChanged ? next : prevList;
      });
    },
    [activeSessionId],
  );

  // Chart & Ticket state for active trading terminal
  const [timeframe, setTimeframe] = useState<OrderflowTimeframe>('1m');
  const [bucketStep, setBucketStep] = useState<number>(0);
  const [candleLimit, setCandleLimit] = useState<number>(18);
  const [endTs, setEndTs] = useState<number | null>(null);
  const [candles, setCandles] = useState<OrderflowCandle[]>([]);
  const [historyBarsCount, setHistoryBarsCount] = useState<number>(0);
  const [liveTicksCount, setLiveTicksCount] = useState<number>(0);
  const [localCachedCount, setLocalCachedCount] = useState<number>(0);
  const [historySource, setHistorySource] = useState<string>('');
  const [lastUpdatedMs, setLastUpdatedMs] = useState<number>(0);
  const [isLoadingOlder, setIsLoadingOlder] = useState<boolean>(false);
  const [candleCoverage, setCandleCoverage] = useState<Partial<DataCoverageMetadata> | null>(null);

  // Order ticket controls
  const [orderType, setOrderType] = useState<'MARKET' | 'LIMIT'>('MARKET');
  const [qty, setQty] = useState<number>(1);
  const [limitPriceStr, setLimitPriceStr] = useState<string>('');
  const [slPtsStr, setSlPtsStr] = useState<string>('20');
  const [tpPtsStr, setTpPtsStr] = useState<string>('40');
  const [tp2PtsStr, setTp2PtsStr] = useState<string>('0');
  const [showDomLadder, setShowDomLadder] = useState<boolean>(false);
  const [showFootprint, setShowFootprint] = useState<boolean>(() => {
    try {
      const v = localStorage.getItem('deepgex_show_footprint_v1');
      return v === null ? true : v === 'true';
    } catch {
      return true;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem('deepgex_show_footprint_v1', String(showFootprint));
    } catch {
      // ignore storage errors
    }
  }, [showFootprint]);
  const [bottomTab, setBottomTab] = useState<'open' | 'ledger'>('open');

  const inFlightRef = useRef<boolean>(false);
  const olderInFlightRef = useRef<boolean>(false);
  const candlesRef = useRef<OrderflowCandle[]>(candles);
  candlesRef.current = candles;
  const activeKeyRef = useRef<string>(`${symbol}|${timeframe}|${bucketStep}|${endTs ?? 'live'}`);
  activeKeyRef.current = `${symbol}|${timeframe}|${bucketStep}|${endTs ?? 'live'}`;

  const openCreateModal = () => {
    setDraft({
      name: `Session ${sessions.length + 1} — ${symbol}`,
      notes: '',
      accountMode: 'prop_eval',
      drawdownMode: 'static',
      defaultSymbol: symbol || 'NQ',
      startingBalance: 100_000,
      profitTargetDollars: 6_000,
      maxDrawdownDollars: 3_000,
      dailyKillSwitchEnabled: false,
      dailyMaxLossDollars: 1_500,
      commissionPerUnit: 2.5,
      defaultQty: 1,
      defaultSlPts: 20,
      defaultTpPts: 40,
      defaultTimeframe: '1m',
      colorway: 'red_green',
    });
    setModalOpen(true);
  };

  const openEditModal = (sess: PaperSession) => {
    setDraft({
      id: sess.id,
      name: sess.name,
      notes: sess.notes,
      accountMode: sess.accountMode,
      drawdownMode: sess.drawdownMode || 'static',
      defaultSymbol: sess.defaultSymbol,
      startingBalance: sess.startingBalance,
      profitTargetDollars: sess.profitTargetDollars,
      maxDrawdownDollars: sess.maxDrawdownDollars,
      dailyKillSwitchEnabled: Boolean(sess.dailyKillSwitchEnabled),
      dailyMaxLossDollars: sess.dailyMaxLossDollars ?? 1_500,
      commissionPerUnit: sess.commissionPerUnit,
      defaultQty: sess.defaultQty,
      defaultSlPts: sess.defaultSlPts,
      defaultTpPts: sess.defaultTpPts,
      defaultTimeframe: sess.defaultTimeframe,
      colorway: sess.colorway,
    });
    setModalOpen(true);
  };

  const handleSaveModal = (openAfterSave: boolean) => {
    const cleanName = draft.name.trim() || `${draft.defaultSymbol} Paper Session`;
    const cleanStart = Math.max(100, Number(draft.startingBalance) || 100_000);
    const cleanTarget = Math.max(0, Number(draft.profitTargetDollars) || 0);
    const cleanDd = Math.max(0, Number(draft.maxDrawdownDollars) || 0);
    const cleanDailyMaxLoss = Math.max(0, Number(draft.dailyMaxLossDollars) || 0);
    const cleanComm = Math.max(0, Number(draft.commissionPerUnit) || 0);
    const cleanQty = Math.max(0.01, Number(draft.defaultQty) || 1);
    const cleanSl = Math.max(0, Number(draft.defaultSlPts) || 0);
    const cleanTp = Math.max(0, Number(draft.defaultTpPts) || 0);

    if (draft.id) {
      setSessions((prev) =>
        prev.map((s) => {
          if (s.id !== draft.id) return s;
          const balanceDelta = cleanStart - s.startingBalance;
          const nextCash = Number((s.cashBalance + balanceDelta).toFixed(2));
          return {
            ...s,
            name: cleanName,
            notes: draft.notes.trim(),
            accountMode: draft.accountMode,
            drawdownMode: draft.drawdownMode,
            defaultSymbol: draft.defaultSymbol,
            startingBalance: cleanStart,
            cashBalance: nextCash,
            peakEquity: Math.max(cleanStart, nextCash, (s.peakEquity || cleanStart) + balanceDelta),
            eodPeakEquity: Math.max(cleanStart, nextCash, (s.eodPeakEquity || cleanStart) + balanceDelta),
            profitTargetDollars: cleanTarget,
            maxDrawdownDollars: cleanDd,
            dailyKillSwitchEnabled: Boolean(draft.dailyKillSwitchEnabled),
            dailyMaxLossDollars: cleanDailyMaxLoss,
            commissionPerUnit: cleanComm,
            defaultQty: cleanQty,
            defaultSlPts: cleanSl,
            defaultTpPts: cleanTp,
            defaultTimeframe: draft.defaultTimeframe,
            colorway: draft.colorway,
            updatedAt: Date.now(),
          };
        }),
      );
      if (activeSessionId === draft.id) {
        setQty(cleanQty);
        setSlPtsStr(String(cleanSl));
        setTpPtsStr(String(cleanTp));
        setTimeframe(draft.defaultTimeframe);
        if (onSymbolChange && draft.defaultSymbol !== symbol) {
          onSymbolChange(draft.defaultSymbol);
        }
      }
      setModalOpen(false);
    } else {
      const created = makeDefaultSession({
        name: cleanName,
        notes: draft.notes.trim(),
        accountMode: draft.accountMode,
        drawdownMode: draft.drawdownMode,
        defaultSymbol: draft.defaultSymbol,
        startingBalance: cleanStart,
        cashBalance: cleanStart,
        peakEquity: cleanStart,
        eodPeakEquity: cleanStart,
        profitTargetDollars: cleanTarget,
        maxDrawdownDollars: cleanDd,
        dailyKillSwitchEnabled: Boolean(draft.dailyKillSwitchEnabled),
        dailyMaxLossDollars: cleanDailyMaxLoss,
        commissionPerUnit: cleanComm,
        defaultQty: cleanQty,
        defaultSlPts: cleanSl,
        defaultTpPts: cleanTp,
        defaultTimeframe: draft.defaultTimeframe,
        colorway: draft.colorway,
      });
      setSessions((prev) => [created, ...prev]);
      setModalOpen(false);
      if (openAfterSave) {
        enterSession(created);
      }
    }
  };

  const enterSession = (sess: PaperSession) => {
    setActiveSessionId(sess.id);
    setQty(sess.defaultQty);
    setSlPtsStr(String(sess.defaultSlPts));
    setTpPtsStr(String(sess.defaultTpPts));
    setTimeframe(sess.defaultTimeframe);
    setLimitPriceStr('');
    setEndTs(null);
    if (onSymbolChange && sess.defaultSymbol && sess.defaultSymbol !== symbol) {
      onSymbolChange(sess.defaultSymbol);
    }
  };

  const resetSession = (sessId: string) => {
    const todayEt = getFuturesSessionDayKey(Date.now());
    setSessions((prev) =>
      prev.map((s) =>
        s.id === sessId
          ? {
              ...s,
              cashBalance: s.startingBalance,
              peakEquity: s.startingBalance,
              eodPeakEquity: s.startingBalance,
              lastEodDayKey: todayEt,
              archivedRealizedPnl: 0,
              archivedWinCount: 0,
              archivedClosedCount: 0,
              positions: [],
              pendingOrders: [],
              closedTrades: [],
              updatedAt: Date.now(),
            }
          : s,
      ),
    );
  };

  const deleteSession = (sessId: string) => {
    setSessions((prev) => prev.filter((s) => s.id !== sessId));
    if (activeSessionId === sessId) {
      setActiveSessionId(null);
    }
    setConfirmDeleteId(null);
    onDeleteSessionFromCloud?.(sessId);
  };

  // ==================== ACTIVE TERMINAL DATA FETCHING & MULTI-SYMBOL QUOTES ====================
  const [quotesBySymbol, setQuotesBySymbol] = useState<
    Record<string, { price: number; bid: number; ask: number; source?: string }>
  >({});

  useEffect(() => {
    if (!snapshot) return;
    setQuotesBySymbol((prev) => {
      const next = { ...prev };
      if (snapshot.spots_by_symbol) {
        for (const [sym, q] of Object.entries(snapshot.spots_by_symbol)) {
          if (q && Number.isFinite(q.price) && q.price > 0) {
            next[sym] = q;
          }
        }
      }
      const activeSnapSym = snapshot.active_symbol || symbol;
      const primary = snapshot.spots?.NQ;
      if (primary && Number.isFinite(primary.price) && primary.price > 0) {
        next[activeSnapSym] = {
          price: primary.price,
          bid: snapshot.orderflow?.best_bid || primary.bid || primary.price,
          ask: snapshot.orderflow?.best_ask || primary.ask || primary.price,
          source: primary.source,
        };
      }
      return next;
    });
  }, [snapshot, symbol]);

  const hasOtherSymbolExposure = useMemo(() => {
    if (!activeSession) return false;
    return (
      activeSession.positions.some((p) => p.symbol !== symbol) ||
      activeSession.pendingOrders.some((o) => o.symbol !== symbol)
    );
  }, [activeSession, symbol]);

  const sseSpotsRef = useRef<PublicSnapshot['spots_by_symbol']>(snapshot?.spots_by_symbol);
  sseSpotsRef.current = snapshot?.spots_by_symbol;
  const exposedOtherSymbolsRef = useRef<string[]>([]);
  exposedOtherSymbolsRef.current = useMemo(() => {
    if (!activeSession) return [];
    const set = new Set<string>();
    for (const p of activeSession.positions) {
      if (p.symbol !== symbol) set.add(p.symbol);
    }
    for (const o of activeSession.pendingOrders) {
      if (o.symbol !== symbol) set.add(o.symbol);
    }
    return Array.from(set);
  }, [activeSession, symbol]);

  useEffect(() => {
    if (!activeSessionId || !hasOtherSymbolExposure || !autoRefresh) return;
    let cancelled = false;
    const pollQuotes = async () => {
      const spots = sseSpotsRef.current;
      const others = exposedOtherSymbolsRef.current;
      if (
        others.length > 0 &&
        spots &&
        others.every((sym) => {
          const q = spots[sym];
          return Boolean(q && Number.isFinite(q.price) && q.price > 0);
        })
      ) {
        return; // live SSE already supplies fresh quotes for all exposed symbols
      }
      try {
        const res = await guardedFetch('/api/quotes');
        if (!res || !res.ok || cancelled) return;
        const data = await res.json();
        if (data?.quotes && typeof data.quotes === 'object' && !cancelled) {
          setQuotesBySymbol((prev) => ({ ...prev, ...data.quotes }));
        }
      } catch {
        // ignore transient quote poll errors
      }
    };
    void pollQuotes();
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void pollQuotes();
    }, 12_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [activeSessionId, hasOtherSymbolExposure, autoRefresh]);

  const multiplier = SYMBOL_MULTIPLIER[symbol] ?? 1;
  const activeQuote =
    snapshot?.spots_by_symbol?.[symbol] ??
    (snapshot?.active_symbol === symbol || !snapshot?.active_symbol ? snapshot?.spots?.NQ : undefined) ??
    quotesBySymbol[symbol];
  const spotPrice = activeQuote?.price || (candles.length ? candles[candles.length - 1].c : 0);
  const bestBid =
    snapshot?.active_symbol === symbol || !snapshot?.active_symbol
      ? snapshot?.orderflow?.best_bid || activeQuote?.bid || spotPrice
      : activeQuote?.bid || spotPrice;
  const bestAsk =
    snapshot?.active_symbol === symbol || !snapshot?.active_symbol
      ? snapshot?.orderflow?.best_ask || activeQuote?.ask || spotPrice
      : activeQuote?.ask || spotPrice;

  const getQuoteForSymbol = useCallback(
    (sym: string): { price: number; bid: number; ask: number } | null => {
      if (sym === symbol && spotPrice > 0) {
        return {
          price: spotPrice,
          bid: bestBid > 0 ? bestBid : spotPrice,
          ask: bestAsk > 0 ? bestAsk : spotPrice,
        };
      }
      const q = snapshot?.spots_by_symbol?.[sym] ?? quotesBySymbol[sym];
      if (!q || !Number.isFinite(q.price) || q.price <= 0) return null;
      return {
        price: q.price,
        bid: Number.isFinite(q.bid) && q.bid > 0 ? q.bid : q.price,
        ask: Number.isFinite(q.ask) && q.ask > 0 ? q.ask : q.price,
      };
    },
    [symbol, spotPrice, bestBid, bestAsk, snapshot?.spots_by_symbol, quotesBySymbol],
  );

  const gexLevels: GexStrikeRow[] = snapshot?.gex_levels_top || EMPTY_LIST;
  const gexKeyLevels: GexKeyLevel[] = snapshot?.gex_key_levels || EMPTY_LIST;
  const callWallNq = snapshot?.dealer_exposure?.call_wall_nq ?? null;
  const putWallNq = snapshot?.dealer_exposure?.put_wall_nq ?? null;
  const gammaFlipNq = snapshot?.dealer_exposure?.gamma_flip_nq ?? null;

  useEffect(() => {
    setEndTs(null);
    setLimitPriceStr('');
  }, [symbol]);

  useEffect(() => {
    if (!activeSessionId) return;
    let cancelled = false;
    const reqKey = `${symbol}|${timeframe}|${bucketStep}|${endTs ?? 'live'}`;
    void loadOrderflowCandlesFromIdb(symbol, timeframe).then((stored) => {
      if (cancelled || activeKeyRef.current !== reqKey) return;
      setLocalCachedCount(stored.length);
      setCandles(endTs === null ? stored : stored.filter((c) => c.t <= endTs));
    });
    return () => {
      cancelled = true;
    };
  }, [activeSessionId, symbol, timeframe, bucketStep, endTs]);

  const fetchCandles = useCallback(
    async (isDeepLoad: boolean) => {
      if (!activeSessionId) return;
      if (!isDeepLoad && inFlightRef.current) return;
      inFlightRef.current = true;
      const reqKey = `${symbol}|${timeframe}|${bucketStep}|${endTs ?? 'live'}`;
      try {
        const fetchLimit = endTs !== null ? 600 : isDeepLoad ? 950 : 30;
        const focusArg = `&focus=${Math.min(Math.max(candleLimit, 12), 48)}`;
        const url = `/api/orderflow/candles?symbol=${encodeURIComponent(symbol)}&timeframe=${encodeURIComponent(timeframe)}&bucket=${bucketStep}&limit=${fetchLimit}${focusArg}${endTs !== null ? `&endTs=${endTs}` : ''}`;
        const res = await guardedFetch(url);
        if (!res || !res.ok) return;
        const data = await res.json();
        if (activeKeyRef.current !== reqKey) return;
        if (Array.isArray(data.candles)) {
          const incoming: OrderflowCandle[] = data.candles;
          setHistoryBarsCount(Number(data.history_bars_count || incoming.length));
          setLiveTicksCount(Number(data.live_ticks_count || 0));
          if (typeof data.history_source === 'string') setHistorySource(data.history_source);
          if (data.data_coverage && typeof data.data_coverage === 'object') setCandleCoverage(data.data_coverage);
          setLastUpdatedMs(Date.now());
          if (incoming.length > 0) {
            const nextMerged = endTs !== null ? incoming : mergeCandleSeries(candlesRef.current, incoming, 6000, timeframe);
            setCandles(nextMerged);
            if (isDeepLoad) {
              const stored = await saveOrderflowCandlesToIdb(symbol, timeframe, incoming);
              if (activeKeyRef.current === reqKey) setLocalCachedCount(stored.length);
            }
          }
        }
      } catch {
        // retain buffered candles
      } finally {
        inFlightRef.current = false;
      }
    },
    [activeSessionId, symbol, timeframe, bucketStep, endTs, candleLimit],
  );

  useEffect(() => {
    if (!activeSessionId) return;
    void fetchCandles(true);
  }, [activeSessionId, fetchCandles]);

  useEffect(() => {
    if (!activeSessionId || !autoRefresh || endTs !== null) return;
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void fetchCandles(false);
    }, 8_000);
    return () => clearInterval(timer);
  }, [activeSessionId, autoRefresh, endTs, fetchCandles]);

  const handleNeedOlderHistory = useCallback(
    async (oldestTs: number) => {
      if (!activeSessionId || olderInFlightRef.current || endTs !== null) return;
      olderInFlightRef.current = true;
      setIsLoadingOlder(true);
      const reqKey = `${symbol}|${timeframe}|${bucketStep}|live`;
      try {
        const url = `/api/orderflow/candles?symbol=${encodeURIComponent(symbol)}&timeframe=${encodeURIComponent(timeframe)}&bucket=${bucketStep}&limit=480&focus=${Math.min(Math.max(candleLimit, 12), 48)}&endTs=${oldestTs - 1}`;
        const res = await guardedFetch(url);
        if (!res || !res.ok) return;
        const data = await res.json();
        if (activeKeyRef.current !== reqKey) return;
        if (Array.isArray(data.candles) && data.candles.length > 0) {
          setCandles((prev) => mergeCandleSeries(prev, data.candles, 5000, timeframe));
        }
      } catch {
        // ignore
      } finally {
        olderInFlightRef.current = false;
        setIsLoadingOlder(false);
      }
    },
    [activeSessionId, symbol, timeframe, bucketStep, endTs, candleLimit],
  );

  // ==================== LIVE STATIC SL / MULTI-TP & PENDING LIMIT TICK ENGINE (NEVER AUTO-MOVES SL/TP) ====================
  useEffect(() => {
    if (!activeSessionId) return;
    updateActiveSession((prev) => {
      let changed = false;
      let cash = prev.cashBalance;
      const now = Date.now();
      const todayEt = getFuturesSessionDayKey(now);
      const nextPositions: PaperPosition[] = [];
      const newlyClosed: PaperClosedTrade[] = [];

      for (const pos of prev.positions) {
        const q = getQuoteForSymbol(pos.symbol);
        if (!q) {
          nextPositions.push(pos);
          continue;
        }
        const mult = SYMBOL_MULTIPLIER[pos.symbol] ?? 1;
        const mark = pos.side === 'LONG' ? q.bid : q.ask;
        const curSl = pos.slPrice;
        let remQty = pos.qty;
        const initQty = pos.initialQty ?? pos.qty;

        // 1) Check static Stop Loss hit
        const slHit =
          curSl !== null &&
          (pos.side === 'LONG' ? mark <= curSl : mark >= curSl);
        if (slHit && curSl !== null) {
          changed = true;
          const pts = pos.side === 'LONG' ? curSl - pos.entryPrice : pos.entryPrice - curSl;
          const comm = (prev.commissionPerUnit || 0) * remQty * 2;
          const pnl = pts * remQty * mult - comm;
          cash += pnl;
          newlyClosed.push({
            id: `${pos.id}-sl-${now}`,
            symbol: pos.symbol,
            side: pos.side,
            qty: remQty,
            entryPrice: pos.entryPrice,
            exitPrice: curSl,
            entryTime: pos.entryTime,
            exitTime: now,
            pnlDollars: pnl,
            pnlPoints: pts,
            commission: comm,
            reason: 'SL',
            setupTag: 'Untagged',
            note: '',
          });
          continue;
        }

        // 2) Check Multi-TP levels (#91) — partial exits without ever moving SL or remaining TPs
        const tpLevels: MultiTpLevel[] =
          pos.tpLevels && pos.tpLevels.length > 0
            ? pos.tpLevels.map((t) => ({ ...t }))
            : pos.tpPrice !== null
              ? [{ id: 'tp1', price: pos.tpPrice, closePct: 100, hit: false, label: 'TP1' }]
              : [];

        for (let ti = 0; ti < tpLevels.length; ti++) {
          const tp = tpLevels[ti];
          if (tp.hit || remQty <= 1e-6) continue;
          const tpHit = pos.side === 'LONG' ? mark >= tp.price : mark <= tp.price;
          if (!tpHit) continue;
          changed = true;
          tp.hit = true;
          const isLastActive = tpLevels.slice(ti + 1).every((nxt) => nxt.hit);
          const rawClose = isLastActive ? remQty : Number(((initQty * tp.closePct) / 100).toFixed(4));
          const closeQty = Math.min(remQty, Math.max(0.01, rawClose));
          const pts = pos.side === 'LONG' ? tp.price - pos.entryPrice : pos.entryPrice - tp.price;
          const comm = (prev.commissionPerUnit || 0) * closeQty * 2;
          const pnl = pts * closeQty * mult - comm;
          cash += pnl;
          remQty = Number((remQty - closeQty).toFixed(4));
          newlyClosed.push({
            id: `${pos.id}-${tp.id}-${now}`,
            symbol: pos.symbol,
            side: pos.side,
            qty: closeQty,
            entryPrice: pos.entryPrice,
            exitPrice: tp.price,
            entryTime: pos.entryTime,
            exitTime: now,
            pnlDollars: pnl,
            pnlPoints: pts,
            commission: comm,
            reason: 'TP',
            setupTag: 'Untagged',
            note: tp.label || '',
          });
        }

        if (remQty <= 1e-6) {
          continue;
        }
        const activeTps = tpLevels.filter((t) => !t.hit);
        const primaryTp = activeTps.length > 0 ? activeTps[activeTps.length - 1].price : null;
        nextPositions.push({
          ...pos,
          qty: remQty,
          initialQty: initQty,
          tpLevels: tpLevels.length > 0 ? tpLevels : undefined,
          tpPrice: primaryTp,
        });
      }

      // Compute live equity & check Prop Eval / Daily Kill Switch lock BEFORE filling new pending limits
      let allUnrealized = 0;
      for (const p of nextPositions) {
        const q = getQuoteForSymbol(p.symbol);
        if (!q) continue;
        const mark = p.side === 'LONG' ? q.bid : q.ask;
        const pts = p.side === 'LONG' ? mark - p.entryPrice : p.entryPrice - mark;
        allUnrealized += pts * p.qty * (SYMBOL_MULTIPLIER[p.symbol] ?? 1);
      }
      const equityBeforeLimits = cash + allUnrealized;
      const baseHwmForLock =
        prev.drawdownMode === 'trailing_hwm' || prev.drawdownMode === 'trailing_unrealized'
          ? Math.max(prev.startingBalance, prev.peakEquity || prev.startingBalance, equityBeforeLimits)
          : prev.drawdownMode === 'trailing_eod'
            ? Math.max(prev.startingBalance, prev.eodPeakEquity || prev.startingBalance)
            : prev.startingBalance;
      const lockFloor =
        prev.accountMode === 'prop_eval' && prev.maxDrawdownDollars > 0
          ? baseHwmForLock - prev.maxDrawdownDollars
          : null;
      const isBreachedNow = lockFloor !== null && equityBeforeLimits <= lockFloor;
      const todayRealizedNow = [...newlyClosed, ...prev.closedTrades]
        .filter((t) => getFuturesSessionDayKey(t.exitTime) === todayEt)
        .reduce((s, t) => s + t.pnlDollars, 0);
      const isDailyLockedNow =
        Boolean(prev.dailyKillSwitchEnabled) &&
        prev.dailyMaxLossDollars > 0 &&
        todayRealizedNow + allUnrealized <= -Math.abs(prev.dailyMaxLossDollars);
      const blockNewEntries = isBreachedNow || isDailyLockedNow;

      const remainingOrders: PaperLimitOrder[] = [];
      for (const ord of prev.pendingOrders) {
        const q = getQuoteForSymbol(ord.symbol);
        if (!q || blockNewEntries) {
          remainingOrders.push(ord);
          continue;
        }
        const triggered = ord.side === 'BUY' ? q.ask <= ord.limitPrice : q.bid >= ord.limitPrice;
        if (!triggered) {
          remainingOrders.push(ord);
          continue;
        }
        changed = true;
        const side: 'LONG' | 'SHORT' = ord.side === 'BUY' ? 'LONG' : 'SHORT';
        const slPrice =
          ord.slPts > 0 ? (side === 'LONG' ? ord.limitPrice - ord.slPts : ord.limitPrice + ord.slPts) : null;
        const tpPrice1 =
          ord.tpPts > 0
            ? Number((side === 'LONG' ? ord.limitPrice + ord.tpPts : ord.limitPrice - ord.tpPts).toFixed(2))
            : null;
        const tpPrice2 =
          ord.tp2Pts && ord.tp2Pts > 0
            ? Number((side === 'LONG' ? ord.limitPrice + ord.tp2Pts : ord.limitPrice - ord.tp2Pts).toFixed(2))
            : null;
        const tpLevels: MultiTpLevel[] = [];
        if (tpPrice1 !== null && tpPrice2 !== null) {
          tpLevels.push({ id: 'tp1', price: tpPrice1, closePct: 50, hit: false, label: 'TP1' });
          tpLevels.push({ id: 'tp2', price: tpPrice2, closePct: 50, hit: false, label: 'TP2' });
        } else if (tpPrice1 !== null) {
          tpLevels.push({ id: 'tp1', price: tpPrice1, closePct: 100, hit: false, label: 'TP1' });
        }
        const finalTp = tpPrice2 ?? tpPrice1;
        nextPositions.push({
          id: `pos-${now}-${Math.random().toString(36).slice(2, 6)}`,
          symbol: ord.symbol,
          side,
          qty: ord.qty,
          initialQty: ord.qty,
          entryPrice: ord.limitPrice,
          entryTime: now,
          slPrice,
          tpPrice: finalTp,
          tpLevels: tpLevels.length > 0 ? tpLevels : undefined,
        });
      }

      // Compute High-Water Mark & true End-Of-Day Trailing Peak (EOD only ratchets on session day rollover)
      let finalUnrealized = 0;
      for (const p of nextPositions) {
        const q = getQuoteForSymbol(p.symbol);
        if (!q) continue;
        const mark = p.side === 'LONG' ? q.bid : q.ask;
        const pts = p.side === 'LONG' ? mark - p.entryPrice : p.entryPrice - mark;
        finalUnrealized += pts * p.qty * (SYMBOL_MULTIPLIER[p.symbol] ?? 1);
      }
      const nextPeak = Math.max(prev.peakEquity || prev.startingBalance, cash + finalUnrealized);
      if (nextPeak > (prev.peakEquity || prev.startingBalance) + 0.01) {
        changed = true;
      }

      let nextEodPeak = prev.eodPeakEquity || prev.startingBalance;
      let nextEodDay = prev.lastEodDayKey || todayEt;
      if (todayEt !== nextEodDay) {
        nextEodPeak = Math.max(nextEodPeak, cash);
        nextEodDay = todayEt;
        changed = true;
      }

      if (!changed) return prev;
      const capped = appendClosedTradesCapped(prev.closedTrades, newlyClosed, prev);
      return {
        ...prev,
        cashBalance: cash,
        peakEquity: nextPeak,
        eodPeakEquity: nextEodPeak,
        lastEodDayKey: nextEodDay,
        positions: nextPositions,
        pendingOrders: remainingOrders,
        ...capped,
      };
    });
  }, [activeSessionId, getQuoteForSymbol, updateActiveSession]);

  // ==================== ORDER EXECUTION ACTIONS ====================
  const placeDomLimitOrder = useCallback(
    (action: 'BUY' | 'SELL', price: number) => {
      if (!activeSession || !Number.isFinite(price) || price <= 0) return;
      const cleanQty = Math.max(0.01, Number(qty) || 1);
      const slPts = Math.max(0, Number(slPtsStr) || 0);
      const tpPts = Math.max(0, Number(tpPtsStr) || 0);
      const tp2Pts = Math.max(0, Number(tp2PtsStr) || 0);
      const now = Date.now();
      const todayEt = getFuturesSessionDayKey(now);
      updateActiveSession((prev) => {
        let uPnl = 0;
        for (const p of prev.positions) {
          const q = getQuoteForSymbol(p.symbol);
          if (!q) continue;
          const m = p.side === 'LONG' ? q.bid : q.ask;
          uPnl += (p.side === 'LONG' ? m - p.entryPrice : p.entryPrice - m) * p.qty * (SYMBOL_MULTIPLIER[p.symbol] ?? 1);
        }
        const eq = prev.cashBalance + uPnl;
        const hwm =
          prev.drawdownMode === 'trailing_hwm' || prev.drawdownMode === 'trailing_unrealized'
            ? Math.max(prev.startingBalance, prev.peakEquity || prev.startingBalance, eq)
            : prev.drawdownMode === 'trailing_eod'
              ? Math.max(prev.startingBalance, prev.eodPeakEquity || prev.startingBalance)
              : prev.startingBalance;
        const breached = prev.accountMode === 'prop_eval' && prev.maxDrawdownDollars > 0 && eq <= hwm - prev.maxDrawdownDollars;
        const dayReal = prev.closedTrades
          .filter((t) => getFuturesSessionDayKey(t.exitTime) === todayEt)
          .reduce((s, t) => s + t.pnlDollars, 0);
        const dailyLocked =
          Boolean(prev.dailyKillSwitchEnabled) &&
          prev.dailyMaxLossDollars > 0 &&
          dayReal + uPnl <= -Math.abs(prev.dailyMaxLossDollars);
        if (breached || dailyLocked) return prev;
        return {
          ...prev,
          pendingOrders: [
            {
              id: `lim-${now}-${Math.random().toString(36).slice(2, 6)}`,
              symbol,
              side: action,
              qty: cleanQty,
              limitPrice: price,
              slPts,
              tpPts,
              tp2Pts: tp2Pts > 0 ? tp2Pts : undefined,
              createdAt: now,
            },
            ...prev.pendingOrders,
          ],
        };
      });
    },
    [activeSession, qty, slPtsStr, tpPtsStr, tp2PtsStr, symbol, getQuoteForSymbol, updateActiveSession],
  );

  const cancelPendingOrder = useCallback(
    (orderId: string) => {
      updateActiveSession((prev) => ({
        ...prev,
        pendingOrders: prev.pendingOrders.filter((o) => o.id !== orderId),
      }));
    },
    [updateActiveSession],
  );

  const submitOrder = (action: 'BUY' | 'SELL') => {
    if (!activeSession) return;
    const cleanQty = Math.max(0.01, Number(qty) || 1);
    const slPts = Math.max(0, Number(slPtsStr) || 0);
    const tpPts = Math.max(0, Number(tpPtsStr) || 0);
    const tp2Pts = Math.max(0, Number(tp2PtsStr) || 0);
    const now = Date.now();
    const todayEt = getFuturesSessionDayKey(now);

    if (orderType === 'LIMIT') {
      const lpx = Number(limitPriceStr) || spotPrice;
      if (!Number.isFinite(lpx) || lpx <= 0) return;
      placeDomLimitOrder(action, lpx);
      return;
    }

    const fillPx = action === 'BUY' ? (bestAsk > 0 ? bestAsk : spotPrice) : bestBid > 0 ? bestBid : spotPrice;
    if (fillPx <= 0) return;
    const incomingSide: 'LONG' | 'SHORT' = action === 'BUY' ? 'LONG' : 'SHORT';

    updateActiveSession((prev) => {
      let uPnl = 0;
      for (const p of prev.positions) {
        const q = getQuoteForSymbol(p.symbol);
        if (!q) continue;
        const m = p.side === 'LONG' ? q.bid : q.ask;
        uPnl += (p.side === 'LONG' ? m - p.entryPrice : p.entryPrice - m) * p.qty * (SYMBOL_MULTIPLIER[p.symbol] ?? 1);
      }
      const eq = prev.cashBalance + uPnl;
      const hwm =
        prev.drawdownMode === 'trailing_hwm' || prev.drawdownMode === 'trailing_unrealized'
          ? Math.max(prev.startingBalance, prev.peakEquity || prev.startingBalance, eq)
          : prev.drawdownMode === 'trailing_eod'
            ? Math.max(prev.startingBalance, prev.eodPeakEquity || prev.startingBalance)
            : prev.startingBalance;
      const breached = prev.accountMode === 'prop_eval' && prev.maxDrawdownDollars > 0 && eq <= hwm - prev.maxDrawdownDollars;
      const dayReal = prev.closedTrades
        .filter((t) => getFuturesSessionDayKey(t.exitTime) === todayEt)
        .reduce((s, t) => s + t.pnlDollars, 0);
      const dailyLocked =
        Boolean(prev.dailyKillSwitchEnabled) &&
        prev.dailyMaxLossDollars > 0 &&
        dayReal + uPnl <= -Math.abs(prev.dailyMaxLossDollars);
      if (breached || dailyLocked) return prev;

      let cash = prev.cashBalance;
      const otherPositions = prev.positions.filter((p) => p.symbol !== symbol);
      const symPositions = prev.positions.filter((p) => p.symbol === symbol);
      const newlyClosed: PaperClosedTrade[] = [];

      let remQty = cleanQty;
      const keptSymPositions: PaperPosition[] = [];

      for (const pos of symPositions) {
        if (pos.side === incomingSide || remQty <= 0) {
          keptSymPositions.push(pos);
          continue;
        }
        const closeQty = Math.min(pos.qty, remQty);
        const pts = pos.side === 'LONG' ? fillPx - pos.entryPrice : pos.entryPrice - fillPx;
        const comm = (prev.commissionPerUnit || 0) * closeQty * 2;
        const pnl = pts * closeQty * multiplier - comm;
        cash += pnl;
        const reason: PaperClosedTrade['reason'] = closeQty < pos.qty ? 'MANUAL' : 'REVERSE';
        newlyClosed.push({
          id: `${pos.id}-rev-${now}`,
          symbol,
          side: pos.side,
          qty: closeQty,
          entryPrice: pos.entryPrice,
          exitPrice: fillPx,
          entryTime: pos.entryTime,
          exitTime: now,
          pnlDollars: pnl,
          pnlPoints: pts,
          commission: comm,
          reason,
          setupTag: 'Untagged',
          note: '',
        });
        remQty -= closeQty;
        if (pos.qty - closeQty > 1e-6) {
          const leftQty = Number((pos.qty - closeQty).toFixed(4));
          keptSymPositions.push({
            ...pos,
            qty: leftQty,
            initialQty: Math.min(pos.initialQty ?? pos.qty, leftQty),
          });
        }
      }

      if (remQty > 1e-6) {
        const slPrice = slPts > 0 ? (incomingSide === 'LONG' ? fillPx - slPts : fillPx + slPts) : null;
        const tpPrice1 = tpPts > 0 ? Number((incomingSide === 'LONG' ? fillPx + tpPts : fillPx - tpPts).toFixed(2)) : null;
        const tpPrice2 = tp2Pts > 0 ? Number((incomingSide === 'LONG' ? fillPx + tp2Pts : fillPx - tp2Pts).toFixed(2)) : null;
        const tpLevels: MultiTpLevel[] = [];
        if (tpPrice1 !== null && tpPrice2 !== null) {
          tpLevels.push({ id: 'tp1', price: tpPrice1, closePct: 50, hit: false, label: 'TP1' });
          tpLevels.push({ id: 'tp2', price: tpPrice2, closePct: 50, hit: false, label: 'TP2' });
        } else if (tpPrice1 !== null) {
          tpLevels.push({ id: 'tp1', price: tpPrice1, closePct: 100, hit: false, label: 'TP1' });
        }
        const finalTp = tpPrice2 ?? tpPrice1;
        keptSymPositions.push({
          id: `pos-${now}-${Math.random().toString(36).slice(2, 6)}`,
          symbol,
          side: incomingSide,
          qty: Number(remQty.toFixed(4)),
          initialQty: Number(remQty.toFixed(4)),
          entryPrice: fillPx,
          entryTime: now,
          slPrice,
          tpPrice: finalTp,
          tpLevels: tpLevels.length > 0 ? tpLevels : undefined,
        });
      }

      const capped = appendClosedTradesCapped(prev.closedTrades, newlyClosed, prev);
      return {
        ...prev,
        cashBalance: cash,
        positions: [...otherPositions, ...keptSymPositions],
        ...capped,
      };
    });
  };

  // #91 Manual Partial TP / Close (25%, 50%, 75%, 100%)
  const closePosition = (posId: string, closeFraction = 1) => {
    updateActiveSession((prev) => {
      const target = prev.positions.find((p) => p.id === posId);
      if (!target) return prev;
      const q = getQuoteForSymbol(target.symbol);
      const fillExit = q
        ? target.side === 'LONG'
          ? q.bid
          : q.ask
        : target.entryPrice;
      const mult = SYMBOL_MULTIPLIER[target.symbol] ?? 1;
      const closeQty =
        closeFraction >= 0.999
          ? target.qty
          : Math.min(target.qty, Math.max(0.01, Number((target.qty * closeFraction).toFixed(4))));
      const remQty = Number((target.qty - closeQty).toFixed(4));
      const pts = target.side === 'LONG' ? fillExit - target.entryPrice : target.entryPrice - fillExit;
      const comm = (prev.commissionPerUnit || 0) * closeQty * 2;
      const pnl = pts * closeQty * mult - comm;
      const now = Date.now();
      const closedEntry: PaperClosedTrade = {
        id: `${target.id}-manual-${now}`,
        symbol: target.symbol,
        side: target.side,
        qty: closeQty,
        entryPrice: target.entryPrice,
        exitPrice: fillExit,
        entryTime: target.entryTime,
        exitTime: now,
        pnlDollars: pnl,
        pnlPoints: pts,
        commission: comm,
        reason: 'MANUAL',
        note: closeFraction < 0.999 ? `Partial ${Math.round(closeFraction * 100)}%` : undefined,
      };
      const capped = appendClosedTradesCapped(prev.closedTrades, [closedEntry], prev);
      return {
        ...prev,
        cashBalance: prev.cashBalance + pnl,
        positions:
          remQty > 1e-6
            ? prev.positions.map((p) => (p.id === posId ? { ...p, qty: remQty } : p))
            : prev.positions.filter((p) => p.id !== posId),
        ...capped,
      };
    });
  };

  const moveSlToBreakeven = (posId: string) => {
    updateActiveSession((prev) => ({
      ...prev,
      positions: prev.positions.map((p) => (p.id === posId ? { ...p, slPrice: p.entryPrice } : p)),
    }));
  };

  const updatePositionBracket = (posId: string, field: 'slPrice' | 'tpPrice', price: number | null) => {
    updateActiveSession((prev) => ({
      ...prev,
      positions: prev.positions.map((p) => {
        if (p.id !== posId) return p;
        if (field === 'slPrice') return { ...p, slPrice: price };
        const nextLevels =
          price === null
            ? undefined
            : p.tpLevels && p.tpLevels.length > 0
              ? p.tpLevels.map((t, idx) => (idx === p.tpLevels!.length - 1 ? { ...t, price } : t))
              : [{ id: 'tp1', price, closePct: 100, hit: false, label: 'TP1' }];
        return { ...p, tpPrice: price, tpLevels: nextLevels };
      }),
    }));
  };

  const addPositionTpLevel = (posId: string) => {
    updateActiveSession((prev) => ({
      ...prev,
      positions: prev.positions.map((p) => {
        if (p.id !== posId) return p;
        const existing: MultiTpLevel[] =
          p.tpLevels && p.tpLevels.length > 0
            ? [...p.tpLevels]
            : p.tpPrice !== null
              ? [{ id: 'tp1', price: p.tpPrice, closePct: 50, hit: false, label: 'TP1' }]
              : [];
        const stepOffset = Math.max(Number(tpPtsStr) || prev.defaultTpPts || 20, 10) * 0.5;
        const lastPx = existing.length > 0 ? existing[existing.length - 1].price : p.entryPrice;
        const nextPx = Number((p.side === 'LONG' ? lastPx + stepOffset : lastPx - stepOffset).toFixed(2));
        const nextNum = existing.length + 1;
        const pct = Math.max(25, Math.floor(100 / nextNum));
        const updated = [
          ...existing.map((t) => (!t.hit && t.closePct === 100 ? { ...t, closePct: 50 } : t)),
          { id: `tp${nextNum}-${Date.now().toString().slice(-3)}`, price: nextPx, closePct: pct, hit: false, label: `TP${nextNum}` },
        ];
        return { ...p, tpLevels: updated, tpPrice: nextPx };
      }),
    }));
  };

  const updatePositionTpLevel = (posId: string, tpId: string, patch: { price?: number; closePct?: number }) => {
    updateActiveSession((prev) => ({
      ...prev,
      positions: prev.positions.map((p) => {
        if (p.id !== posId) return p;
        const base =
          p.tpLevels && p.tpLevels.length > 0
            ? p.tpLevels
            : p.tpPrice !== null
              ? [{ id: 'tp1', price: p.tpPrice, closePct: 100, hit: false, label: 'TP1' }]
              : [];
        const next = base.map((t) => (t.id === tpId ? { ...t, ...patch } : t));
        const active = next.filter((t) => !t.hit);
        return { ...p, tpLevels: next, tpPrice: active.length ? active[active.length - 1].price : null };
      }),
    }));
  };

  const removePositionTpLevel = (posId: string, tpId: string) => {
    updateActiveSession((prev) => ({
      ...prev,
      positions: prev.positions.map((p) => {
        if (p.id !== posId || !p.tpLevels) return p;
        const next = p.tpLevels.filter((t) => t.id !== tpId);
        const active = next.filter((t) => !t.hit);
        return { ...p, tpLevels: next.length ? next : undefined, tpPrice: active.length ? active[active.length - 1].price : null };
      }),
    }));
  };

  const handleChartPriceLineChange = useCallback(
    (line: ChartPriceLine, newPrice: number) => {
      if (!line.positionId || !Number.isFinite(newPrice) || newPrice <= 0) return;
      updateActiveSession((prev) => {
        if (line.kind === 'TP') {
          const tpPrefix = `tplvl-${line.positionId}-`;
          if (line.id && line.id.startsWith(tpPrefix)) {
            const tpId = line.id.slice(tpPrefix.length);
            return {
              ...prev,
              positions: prev.positions.map((p) => {
                if (p.id !== line.positionId || !p.tpLevels) return p;
                const next = p.tpLevels.map((t) => (t.id === tpId ? { ...t, price: newPrice } : t));
                const active = next.filter((t) => !t.hit);
                return { ...p, tpLevels: next, tpPrice: active.length ? active[active.length - 1].price : newPrice };
              }),
            };
          }
          return {
            ...prev,
            positions: prev.positions.map((p) => {
              if (p.id !== line.positionId) return p;
              const next = p.tpLevels?.map((t, idx) =>
                idx === (p.tpLevels?.length ?? 1) - 1 ? { ...t, price: newPrice } : t,
              );
              return { ...p, tpPrice: newPrice, tpLevels: next };
            }),
          };
        }
        if (line.kind === 'SL') {
          return {
            ...prev,
            positions: prev.positions.map((p) => (p.id === line.positionId ? { ...p, slPrice: newPrice } : p)),
          };
        }
        if (line.kind === 'LIMIT') {
          return {
            ...prev,
            pendingOrders: prev.pendingOrders.map((o) => (o.id === line.positionId ? { ...o, limitPrice: newPrice } : o)),
          };
        }
        return prev;
      });
    },
    [updateActiveSession],
  );

  const flattenSymbol = () => {
    updateActiveSession((prev) => {
      const targetList = prev.positions.filter((p) => p.symbol === symbol);
      const keepList = prev.positions.filter((p) => p.symbol !== symbol);
      const now = Date.now();
      let cash = prev.cashBalance;
      const closed: PaperClosedTrade[] = [];
      for (const pos of targetList) {
        const q = getQuoteForSymbol(pos.symbol);
        const rawExit = q
          ? pos.side === 'LONG'
            ? q.bid
            : q.ask
          : pos.side === 'LONG'
            ? (bestBid > 0 ? bestBid : spotPrice)
            : bestAsk > 0
              ? bestAsk
              : spotPrice;
        const exitPx = Number.isFinite(rawExit) && rawExit > 0 ? rawExit : pos.entryPrice;
        const pts = pos.side === 'LONG' ? exitPx - pos.entryPrice : pos.entryPrice - exitPx;
        const comm = (prev.commissionPerUnit || 0) * pos.qty * 2;
        const pnl = pts * pos.qty * (SYMBOL_MULTIPLIER[pos.symbol] ?? 1) - comm;
        cash += pnl;
        closed.push({
          id: `${pos.id}-flat-${now}`,
          symbol,
          side: pos.side,
          qty: pos.qty,
          entryPrice: pos.entryPrice,
          exitPrice: exitPx,
          entryTime: pos.entryTime,
          exitTime: now,
          pnlDollars: pnl,
          pnlPoints: pts,
          commission: comm,
          reason: 'FLATTEN',
        });
      }
      const capped = appendClosedTradesCapped(prev.closedTrades, closed, prev);
      return {
        ...prev,
        cashBalance: cash,
        positions: keepList,
        pendingOrders: prev.pendingOrders.filter((o) => o.symbol !== symbol),
        ...capped,
      };
    });
  };

  // ==================== ACTIVE PORTFOLIO METRICS & CHART LINES ====================
  const unrealizedPnl = useMemo(() => {
    if (!activeSession) return 0;
    return activeSession.positions.reduce((acc, pos) => {
      const q = getQuoteForSymbol(pos.symbol);
      if (!q) return acc;
      const mark = pos.side === 'LONG' ? q.bid : q.ask;
      const pts = pos.side === 'LONG' ? mark - pos.entryPrice : pos.entryPrice - mark;
      return acc + pts * pos.qty * (SYMBOL_MULTIPLIER[pos.symbol] ?? 1);
    }, 0);
  }, [activeSession, getQuoteForSymbol]);

  const realizedPnl = useMemo(
    () =>
      activeSession
        ? (activeSession.archivedRealizedPnl || 0) +
          activeSession.closedTrades.reduce((acc, t) => acc + t.pnlDollars, 0)
        : 0,
    [activeSession],
  );
  const totalEquity = (activeSession?.cashBalance ?? 0) + unrealizedPnl;
  const executedCount = activeSession
    ? (activeSession.archivedClosedCount || 0) + activeSession.closedTrades.length
    : 0;
  const winCount = useMemo(
    () =>
      activeSession
        ? (activeSession.archivedWinCount || 0) + activeSession.closedTrades.filter((t) => t.pnlDollars > 0).length
        : 0,
    [activeSession],
  );
  const winRatePct = executedCount > 0 ? (winCount / executedCount) * 100 : 0;

  const symPositions = useMemo(
    () => (activeSession ? activeSession.positions.filter((p) => p.symbol === symbol) : []),
    [activeSession, symbol],
  );
  const symPending = useMemo(
    () => (activeSession ? activeSession.pendingOrders.filter((o) => o.symbol === symbol) : []),
    [activeSession, symbol],
  );

  // Build interactive green Multi-TP & red SL draggable chart lines (#91)
  const chartPriceLines = useMemo<ChartPriceLine[]>(() => {
    const lines: ChartPriceLine[] = [];
    for (const p of symPositions) {
      const mult = SYMBOL_MULTIPLIER[p.symbol] ?? 1;
      lines.push({
        id: `entry-${p.id}`,
        price: p.entryPrice,
        label: `${p.side} ×${p.qty}`,
        color: '#38bdf8',
        draggable: false,
        kind: 'ENTRY',
        positionId: p.id,
      });
      const activeTps = (p.tpLevels && p.tpLevels.length > 0
        ? p.tpLevels
        : p.tpPrice !== null
          ? [{ id: 'tp1', price: p.tpPrice, closePct: 100, hit: false, label: 'TP1' }]
          : []
      ).filter((t) => !t.hit);

      activeTps.forEach((tp, idx) => {
        const tpPts = p.side === 'LONG' ? tp.price - p.entryPrice : p.entryPrice - tp.price;
        const tpDollars = tpPts * p.qty * (tp.closePct / 100) * mult;
        lines.push({
          id: `tplvl-${p.id}-${tp.id}`,
          price: tp.price,
          label: `${tp.label || `TP${idx + 1}`} (${tp.closePct}%)`,
          subtitle: fmtMoneyCompact(tpDollars),
          color: idx === 0 && activeTps.length > 1 ? '#22d3ee' : '#10b981',
          dashed: true,
          draggable: true,
          kind: 'TP',
          positionId: p.id,
        });
      });
      if (p.slPrice !== null) {
        const slPts = p.side === 'LONG' ? p.slPrice - p.entryPrice : p.entryPrice - p.slPrice;
        const slDollars = slPts * p.qty * mult;
        lines.push({
          id: `sl-${p.id}`,
          price: p.slPrice,
          label: 'SL',
          subtitle: fmtMoneyCompact(slDollars),
          color: '#ef4444',
          dashed: true,
          draggable: true,
          kind: 'SL',
          positionId: p.id,
        });
      }
    }
    for (const o of symPending) {
      lines.push({
        id: `lim-${o.id}`,
        price: o.limitPrice,
        label: `LMT ${o.side} ×${o.qty}`,
        color: '#f59e0b',
        dashed: true,
        draggable: true,
        kind: 'LIMIT',
        positionId: o.id,
      });
    }
    return lines;
  }, [symPositions, symPending]);

  const paperPositionZones = useMemo<ChartPositionZone[]>(
    () =>
      symPositions.map((p) => ({
        id: p.id,
        side: p.side,
        entryPrice: p.entryPrice,
        entryTime: p.entryTime,
        tpPrice: p.tpPrice,
        slPrice: p.slPrice,
        qty: p.qty,
        pointMultiplier: SYMBOL_MULTIPLIER[p.symbol] ?? 1,
      })),
    [symPositions],
  );

  const chartMarkers = useMemo<BacktestChartMarker[]>(() => {
    if (!activeSession) return [];
    const markers: BacktestChartMarker[] = [];
    for (const p of symPositions) {
      markers.push({
        time: p.entryTime,
        price: p.entryPrice,
        side: p.side === 'LONG' ? 'BUY' : 'SELL',
        label: `${p.side === 'LONG' ? 'BUY' : 'SELL'} ×${p.qty}`,
      });
    }
    for (const t of activeSession.closedTrades.filter((c) => c.symbol === symbol).slice(0, 40)) {
      markers.push({
        time: t.entryTime,
        price: t.entryPrice,
        side: t.side === 'LONG' ? 'BUY' : 'SELL',
      });
      markers.push({
        time: t.exitTime,
        price: t.exitPrice,
        side: 'EXIT',
        label: fmtMoney(t.pnlDollars),
      });
    }
    return markers;
  }, [activeSession, symPositions, symbol]);

  const mergedCoverage = snapshot?.data_coverage
    ? {
        ...snapshot.data_coverage,
        orderflow_ticks: candleCoverage?.orderflow_ticks || snapshot.data_coverage.orderflow_ticks,
        candles: candleCoverage?.candles || snapshot.data_coverage.candles,
      }
    : (candleCoverage as DataCoverageMetadata | undefined);

  const slNum = Math.max(0, Number(slPtsStr) || 0);
  const tpNum = Math.max(0, Number(tpPtsStr) || 0);
  const estRiskDollars = slNum * Math.max(Number(qty) || 1, 0.01) * multiplier;
  const estRewardDollars = tpNum * Math.max(Number(qty) || 1, 0.01) * multiplier;

  const cwKey = gexKeyLevels.find((k) => k.kind === 'CALL_WALL');
  const flipKey = gexKeyLevels.find((k) => k.kind === 'GAMMA_FLIP');
  const pwKey = gexKeyLevels.find((k) => k.kind === 'PUT_WALL');

  // Lobby aggregate metrics
  const lobbyTotals = useMemo(() => {
    let totalCash = 0;
    let totalStart = 0;
    let totalTrades = 0;
    let totalOpenPos = 0;
    for (const s of sessions) {
      totalCash += s.cashBalance;
      totalStart += s.startingBalance;
      totalTrades += (s.archivedClosedCount || 0) + s.closedTrades.length;
      totalOpenPos += s.positions.length;
    }
    return {
      count: sessions.length,
      totalCash,
      netRealized: totalCash - totalStart,
      totalTrades,
      totalOpenPos,
    };
  }, [sessions]);

  // ==================== CUSTOMIZABLE SESSION MODAL ====================
  const renderSessionModal = () => {
    if (!modalOpen) return null;
    const isEditing = Boolean(draft.id);
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 overflow-y-auto">
        <div className="dc-panel w-full max-w-2xl border border-[var(--dc-border)] shadow-2xl overflow-hidden my-4">
          <div className="px-5 py-3.5 border-b border-[var(--dc-border)] flex items-center justify-between">
            <div>
              <h3 className="text-sm font-semibold text-slate-100">
                {isEditing ? 'Customize Papertrade Session' : 'Create New Papertrade Session'}
              </h3>
              <p className="text-[11px] text-slate-400">
                Configure balance, account rules, risk defaults, and visual chart style. Saved locally across reloads.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setModalOpen(false)}
              className="p-1.5 rounded text-slate-400 hover:text-slate-100 hover:bg-slate-800/60"
              aria-label="Close session settings"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="p-5 space-y-4 text-xs">
            {/* Row 1: Name & Market */}
            <div className="grid grid-cols-1 sm:grid-cols-[1fr_200px] gap-3">
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-slate-300 block">Session Name</label>
                <input
                  type="text"
                  value={draft.name}
                  onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                  placeholder="e.g. NQ London Open Scalps"
                  className="w-full px-3 py-2 rounded border border-[var(--dc-border)] bg-[#0b0e14] text-slate-100 focus:outline-none focus:ring-1 focus:ring-sky-500"
                />
              </div>

              <div className="space-y-1">
                <label className="text-[11px] font-medium text-slate-300 block">Default Market</label>
                <select
                  value={draft.defaultSymbol}
                  onChange={(e) => setDraft((d) => ({ ...d, defaultSymbol: e.target.value }))}
                  className="w-full px-3 py-2 rounded border border-[var(--dc-border)] bg-[#0b0e14] font-mono text-slate-100 focus:outline-none focus:ring-1 focus:ring-sky-500"
                >
                  {MARKET_CATALOG.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.id} — {m.futureLabel}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Row 2: Account Mode & Starting Capital */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-slate-300 block">Account Mode</label>
                <div className="grid grid-cols-2 gap-1 p-0.5 dc-subpanel">
                  {[
                    { id: 'prop_eval' as const, label: 'Prop Evaluation' },
                    { id: 'standard' as const, label: 'Standard Cash' },
                  ].map((mode) => (
                    <button
                      key={mode.id}
                      type="button"
                      onClick={() => setDraft((d) => ({ ...d, accountMode: mode.id }))}
                      className={`py-1.5 rounded text-xs font-medium transition-colors ${
                        draft.accountMode === mode.id
                          ? 'bg-sky-600 text-white'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {mode.label}
                    </button>
                  ))}
                </div>
                {draft.accountMode === 'prop_eval' && (
                  <div className="space-y-2 pt-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10.5px] text-slate-400">Drawdown Mode (#88)</span>
                      <div className="grid grid-cols-3 gap-1 p-0.5 dc-subpanel">
                        {[
                          { id: 'static' as const, label: 'Static' },
                          { id: 'trailing_unrealized' as const, label: 'Trailing Unrl' },
                          { id: 'trailing_eod' as const, label: 'EOD Trail' },
                        ].map((dm) => {
                          const isSelected =
                            draft.drawdownMode === dm.id ||
                            (dm.id === 'trailing_unrealized' && draft.drawdownMode === 'trailing_hwm');
                          return (
                            <button
                              key={dm.id}
                              type="button"
                              onClick={() => setDraft((d) => ({ ...d, drawdownMode: dm.id }))}
                              className={`px-2 py-1 rounded text-[10px] font-medium transition-colors whitespace-nowrap ${
                                isSelected
                                  ? 'bg-sky-600 text-white'
                                  : 'text-slate-400 hover:text-slate-200'
                              }`}
                            >
                              {dm.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                )}
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <label className="text-[11px] font-medium text-slate-300">Starting Balance ($)</label>
                  <div className="flex items-center gap-1 font-mono text-[10px]">
                    {[25_000, 50_000, 100_000, 250_000].map((amt) => (
                      <button
                        key={amt}
                        type="button"
                        onClick={() =>
                          setDraft((d) => ({
                            ...d,
                            startingBalance: amt,
                            profitTargetDollars: Math.round(amt * 0.06),
                            maxDrawdownDollars: Math.round(amt * 0.03),
                          }))
                        }
                        className={`px-1.5 py-0.5 rounded border ${
                          draft.startingBalance === amt
                            ? 'border-sky-500/60 bg-sky-500/20 text-sky-300'
                            : 'border-[var(--dc-border)] text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        ${amt / 1000}k
                      </button>
                    ))}
                  </div>
                </div>
                <input
                  type="number"
                  min={100}
                  step={1000}
                  value={draft.startingBalance}
                  onChange={(e) => setDraft((d) => ({ ...d, startingBalance: Number(e.target.value) }))}
                  className="w-full px-3 py-1.5 rounded border border-[var(--dc-border)] bg-[#0b0e14] font-mono text-slate-100"
                />
              </div>
            </div>

            {/* Row 3: Risk Rules, Optional Daily Kill Switch (#89) & Commission */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-emerald-400 block">
                  Profit Target ($) {draft.accountMode === 'standard' ? '(Optional)' : ''}
                </label>
                <input
                  type="number"
                  min={0}
                  step={500}
                  value={draft.profitTargetDollars}
                  onChange={(e) => setDraft((d) => ({ ...d, profitTargetDollars: Number(e.target.value) }))}
                  className="w-full px-3 py-1.5 rounded border border-[var(--dc-border)] bg-[#0b0e14] font-mono text-slate-100"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-rose-400 block">
                  Max Drawdown Limit ($) {draft.accountMode === 'standard' ? '(Optional)' : ''}
                </label>
                <input
                  type="number"
                  min={0}
                  step={250}
                  value={draft.maxDrawdownDollars}
                  onChange={(e) => setDraft((d) => ({ ...d, maxDrawdownDollars: Number(e.target.value) }))}
                  className="w-full px-3 py-1.5 rounded border border-[var(--dc-border)] bg-[#0b0e14] font-mono text-slate-100"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-slate-300 block">Commission / Lot / Side ($)</label>
                <input
                  type="number"
                  min={0}
                  step={0.25}
                  value={draft.commissionPerUnit}
                  onChange={(e) => setDraft((d) => ({ ...d, commissionPerUnit: Number(e.target.value) }))}
                  className="w-full px-3 py-1.5 rounded border border-[var(--dc-border)] bg-[#0b0e14] font-mono text-slate-100"
                />
              </div>
            </div>

            {/* #89 Optional Daily Max-Loss Kill Switch (defaults OFF) */}
            <div className="dc-subpanel p-3 flex flex-wrap items-center justify-between gap-3">
              <label className="inline-flex items-center gap-2 text-xs text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={draft.dailyKillSwitchEnabled}
                  onChange={(e) => setDraft((d) => ({ ...d, dailyKillSwitchEnabled: e.target.checked }))}
                  className="accent-rose-500"
                />
                <span>Enable Optional Daily Max-Loss Kill Switch</span>
              </label>
              <div className="flex items-center gap-2">
                <span className="text-[11px] text-slate-400">Daily Limit ($)</span>
                <input
                  type="number"
                  min={100}
                  step={100}
                  disabled={!draft.dailyKillSwitchEnabled}
                  value={draft.dailyMaxLossDollars}
                  onChange={(e) => setDraft((d) => ({ ...d, dailyMaxLossDollars: Number(e.target.value) }))}
                  className="w-28 px-2.5 py-1 rounded border border-[var(--dc-border)] bg-[#0b0e14] font-mono text-slate-100 disabled:opacity-40"
                />
              </div>
            </div>

            {/* Row 4: Ticket & Chart Defaults */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="space-y-1">
                <label className="text-[11px] text-slate-400 block">Default Size</label>
                <input
                  type="number"
                  min={0.01}
                  step={1}
                  value={draft.defaultQty}
                  onChange={(e) => setDraft((d) => ({ ...d, defaultQty: Number(e.target.value) }))}
                  className="w-full px-3 py-1.5 rounded border border-[var(--dc-border)] bg-[#0b0e14] font-mono text-slate-100"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[11px] text-rose-400 block">Default SL (pts)</label>
                <input
                  type="number"
                  min={0}
                  step={0.5}
                  value={draft.defaultSlPts}
                  onChange={(e) => setDraft((d) => ({ ...d, defaultSlPts: Number(e.target.value) }))}
                  className="w-full px-3 py-1.5 rounded border border-[var(--dc-border)] bg-[#0b0e14] font-mono text-slate-100"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[11px] text-emerald-400 block">Default TP (pts)</label>
                <input
                  type="number"
                  min={0}
                  step={0.5}
                  value={draft.defaultTpPts}
                  onChange={(e) => setDraft((d) => ({ ...d, defaultTpPts: Number(e.target.value) }))}
                  className="w-full px-3 py-1.5 rounded border border-[var(--dc-border)] bg-[#0b0e14] font-mono text-slate-100"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[11px] text-slate-400 block">Timeframe</label>
                <select
                  value={draft.defaultTimeframe}
                  onChange={(e) => setDraft((d) => ({ ...d, defaultTimeframe: e.target.value as OrderflowTimeframe }))}
                  className="w-full px-3 py-1.5 rounded border border-[var(--dc-border)] bg-[#0b0e14] font-mono text-slate-100"
                >
                  {(['1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w', '1M'] as OrderflowTimeframe[]).map((tf) => (
                    <option key={tf} value={tf}>
                      {tf}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Row 5: Footprint Colorway */}
            <div className="space-y-1.5">
              <label className="text-[11px] font-medium text-slate-300 block">Candle &amp; Footprint Box Colorway</label>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {CANDLE_COLORWAYS.map((cw) => (
                  <button
                    key={cw.id}
                    type="button"
                    onClick={() => setDraft((d) => ({ ...d, colorway: cw.id }))}
                    className={`flex items-center justify-between px-3 py-2 rounded border text-left transition-colors ${
                      draft.colorway === cw.id
                        ? 'border-sky-500 bg-sky-500/10 text-slate-100'
                        : 'border-[var(--dc-border)] dc-subpanel text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <span className="text-[11px] font-medium">{cw.label}</span>
                    <span className="flex items-center gap-1 shrink-0">
                      <span
                        className="w-3 h-3 rounded-xs border border-white/20"
                        style={{ backgroundColor: cw.bullFill }}
                      />
                      <span
                        className="w-3 h-3 rounded-xs border border-white/20"
                        style={{ backgroundColor: cw.bearFill }}
                      />
                    </span>
                  </button>
                ))}
              </div>
            </div>

            {/* Row 6: Playbook Notes */}
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-slate-300 block">Session Rules / Playbook Notes</label>
              <textarea
                rows={2}
                value={draft.notes}
                onChange={(e) => setDraft((d) => ({ ...d, notes: e.target.value }))}
                placeholder="Max 2 trades per morning, only fade CW/PW with 75%+ absorption..."
                className="w-full px-3 py-2 rounded border border-[var(--dc-border)] bg-[#0b0e14] text-slate-100 focus:outline-none focus:ring-1 focus:ring-sky-500"
              />
            </div>
          </div>

          <div className="px-5 py-3.5 border-t border-[var(--dc-border)] bg-[#0b0e14]/70 flex items-center justify-end gap-2.5">
            <button
              type="button"
              onClick={() => setModalOpen(false)}
              className="px-3 py-1.5 rounded border border-[var(--dc-border)] text-xs text-slate-300 hover:text-white"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => handleSaveModal(false)}
              className="px-3.5 py-1.5 rounded border border-sky-500/40 bg-sky-500/15 hover:bg-sky-500/25 text-sky-300 text-xs font-medium"
            >
              {isEditing ? 'Save Changes' : 'Create & Save to Lobby'}
            </button>
            {!isEditing && (
              <button
                type="button"
                onClick={() => handleSaveModal(true)}
                className="px-3.5 py-1.5 rounded bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold"
              >
                Create &amp; Open Terminal
              </button>
            )}
          </div>
        </div>
      </div>
    );
  };

  // ==================== VIEW 1: SESSIONS LOBBY (DEFAULT LANDING VIEW) ====================
  if (!activeSession) {
    return (
      <div className="space-y-5">
        {renderSessionModal()}

        {/* Lobby Header + Aggregate Strip */}
        <section className="dc-panel p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                Papertrade Sessions
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Choose a saved evaluation or cash session below to open the execution terminal, or create a customized session.
              </p>
            </div>
            <button
              type="button"
              onClick={openCreateModal}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold transition-colors whitespace-nowrap shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>New Session</span>
            </button>
          </div>

          <div className="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-[var(--dc-border)] border border-[var(--dc-border)] rounded-lg overflow-hidden bg-[#0b0e14]/50">
            <div className="px-4 py-3">
              <div className="text-[11px] text-slate-500">Saved Sessions</div>
              <div className="text-base font-semibold mt-0.5 font-mono tabular-nums text-slate-100">
                {lobbyTotals.count}
              </div>
            </div>
            <div className="px-4 py-3">
              <div className="text-[11px] text-slate-500">Combined Cash Equity</div>
              <div className="text-base font-semibold mt-0.5 font-mono tabular-nums text-slate-100">
                {fmtCurrency(lobbyTotals.totalCash)}
              </div>
            </div>
            <div className="px-4 py-3">
              <div className="text-[11px] text-slate-500">Combined Net PnL</div>
              <div
                className={`text-base font-semibold mt-0.5 font-mono tabular-nums ${
                  lobbyTotals.netRealized > 0
                    ? 'text-emerald-400'
                    : lobbyTotals.netRealized < 0
                      ? 'text-rose-400'
                      : 'text-slate-300'
                }`}
              >
                {fmtMoney(lobbyTotals.netRealized)}
              </div>
            </div>
            <div className="px-4 py-3">
              <div className="text-[11px] text-slate-500">Activity Across Sessions</div>
              <div className="text-base font-semibold mt-0.5 font-mono tabular-nums text-sky-400">
                {lobbyTotals.totalTrades} Closed · {lobbyTotals.totalOpenPos} Open
              </div>
            </div>
          </div>
        </section>

        {/* Saved Sessions Grid */}
        {sessions.length === 0 ? (
          <section className="dc-panel p-10 text-center space-y-3">
            <h3 className="text-sm font-semibold text-slate-200">No Saved Papertrade Sessions</h3>
            <p className="text-xs text-slate-400 max-w-md mx-auto">
              Create your first customizable paper trading account with custom balance, prop evaluation rules, commissions, and chart colorway.
            </p>
            <button
              type="button"
              onClick={openCreateModal}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Create First Session</span>
            </button>
          </section>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {sessions.map((sess) => {
              const netPnl = sess.cashBalance - sess.startingBalance;
              const returnPct = sess.startingBalance > 0 ? (netPnl / sess.startingBalance) * 100 : 0;
              const sessClosedCount = (sess.archivedClosedCount || 0) + sess.closedTrades.length;
              const sessWins = (sess.archivedWinCount || 0) + sess.closedTrades.filter((t) => t.pnlDollars > 0).length;
              const sessWr = sessClosedCount > 0 ? (sessWins / sessClosedCount) * 100 : 0;
              const cwSpec = CANDLE_COLORWAYS.find((c) => c.id === sess.colorway) || CANDLE_COLORWAYS[0];
              const evalProgress =
                sess.accountMode === 'prop_eval' && sess.profitTargetDollars > 0
                  ? Math.max(0, Math.min(100, (netPnl / sess.profitTargetDollars) * 100))
                  : null;
              const hwmBase =
                sess.drawdownMode === 'trailing_hwm' || sess.drawdownMode === 'trailing_unrealized'
                  ? Math.max(sess.startingBalance, sess.peakEquity || sess.startingBalance)
                  : sess.drawdownMode === 'trailing_eod'
                    ? Math.max(sess.startingBalance, sess.eodPeakEquity || sess.startingBalance)
                    : sess.startingBalance;
              const ddBreached =
                sess.accountMode === 'prop_eval' &&
                sess.maxDrawdownDollars > 0 &&
                sess.cashBalance <= hwmBase - Math.abs(sess.maxDrawdownDollars);

              return (
                <article
                  key={sess.id}
                  className="dc-panel flex flex-col justify-between border border-[var(--dc-border)] hover:border-sky-500/40 transition-colors overflow-hidden"
                >
                  <div className="p-4 space-y-3">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <h3 className="text-sm font-semibold text-slate-100 truncate">{sess.name}</h3>
                        <p className="text-[11px] font-mono tabular-nums text-slate-400 mt-0.5">
                          {sess.defaultSymbol} · {sess.defaultTimeframe} ·{' '}
                          {sess.accountMode === 'prop_eval'
                            ? sess.drawdownMode === 'trailing_eod'
                              ? 'Prop (EOD Trail)'
                              : sess.drawdownMode === 'trailing_hwm' || sess.drawdownMode === 'trailing_unrealized'
                                ? 'Prop (Trailing Unrl)'
                                : 'Prop (Static)'
                            : 'Standard Cash'}
                        </p>
                      </div>
                      <span className="flex items-center gap-1 shrink-0 pt-1" title={`Colorway: ${cwSpec.label}`}>
                        <span
                          className="w-2.5 h-2.5 rounded-xs border border-white/20"
                          style={{ backgroundColor: cwSpec.bullFill }}
                        />
                        <span
                          className="w-2.5 h-2.5 rounded-xs border border-white/20"
                          style={{ backgroundColor: cwSpec.bearFill }}
                        />
                      </span>
                    </div>

                    {/* Key Session Metrics */}
                    <div className="grid grid-cols-2 gap-2.5 dc-subpanel p-3 font-mono tabular-nums">
                      <div>
                        <div className="text-[10px] text-slate-500 font-sans">Cash Equity</div>
                        <div className="text-sm font-semibold text-slate-100 mt-0.5">
                          {fmtCurrency(sess.cashBalance)}
                        </div>
                      </div>
                      <div className="text-right">
                        <div className="text-[10px] text-slate-500 font-sans">Net PnL ({returnPct >= 0 ? '+' : ''}{returnPct.toFixed(2)}%)</div>
                        <div
                          className={`text-sm font-semibold mt-0.5 ${
                            netPnl > 0 ? 'text-emerald-400' : netPnl < 0 ? 'text-rose-400' : 'text-slate-300'
                          }`}
                        >
                          {fmtMoney(netPnl)}
                        </div>
                      </div>
                    </div>

                    {/* Prop Eval Progress or Standard Summary */}
                    {sess.accountMode === 'prop_eval' && sess.profitTargetDollars > 0 && (
                      <div className="space-y-1">
                        <div className="flex items-center justify-between text-[10.5px] font-mono tabular-nums">
                          <span className="text-slate-400">
                            Target +${sess.profitTargetDollars.toLocaleString()}
                          </span>
                          <span className={ddBreached ? 'text-rose-400 font-semibold' : 'text-sky-400'}>
                            {ddBreached ? 'MAX DD BREACHED' : `${(evalProgress ?? 0).toFixed(0)}% to target`}
                          </span>
                        </div>
                        <div className="h-1.5 rounded-full bg-slate-800 overflow-hidden">
                          <div
                            className={`h-full transition-all ${ddBreached ? 'bg-rose-500' : 'bg-emerald-500'}`}
                            style={{ width: `${evalProgress ?? 0}%` }}
                          />
                        </div>
                      </div>
                    )}

                    <div className="text-[11px] font-mono tabular-nums text-slate-400 flex flex-wrap items-center justify-between gap-2">
                      <span>
                        {sessClosedCount} Trades · {sessWr.toFixed(0)}% Win
                      </span>
                      <span>
                        {sess.positions.length} Open · SL {sess.defaultSlPts} / TP {sess.defaultTpPts}
                      </span>
                    </div>

                    {sess.notes && (
                      <p className="text-[11px] text-slate-400 line-clamp-2 border-t border-[var(--dc-border)] pt-2">
                        {sess.notes}
                      </p>
                    )}
                  </div>

                  {/* Card Footer Actions */}
                  <div className="px-4 py-2.5 border-t border-[var(--dc-border)] bg-[#0b0e14]/70 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => openEditModal(sess)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] text-slate-300 hover:text-white hover:bg-slate-800/70"
                        title="Customize session settings"
                      >
                        <Settings2 className="w-3.5 h-3.5" />
                        <span>Customize</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => resetSession(sess.id)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] text-slate-400 hover:text-amber-300 hover:bg-slate-800/70"
                        title="Reset session balance to starting capital"
                      >
                        <RotateCcw className="w-3 h-3" />
                      </button>
                      {confirmDeleteId === sess.id ? (
                        <button
                          type="button"
                          onClick={() => deleteSession(sess.id)}
                          className="px-2 py-1 rounded bg-rose-600 text-white text-[10.5px] font-semibold"
                        >
                          Confirm Delete
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(sess.id)}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] text-slate-400 hover:text-rose-400 hover:bg-slate-800/70"
                          title="Delete session"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={() => enterSession(sess)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold transition-colors"
                    >
                      <Play className="w-3 h-3" />
                      <span>Open Terminal</span>
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  // ==================== VIEW 2: ACTIVE SESSION EXECUTION TERMINAL ====================
  const netSessionPnl = totalEquity - activeSession.startingBalance;
  const hwmEquityBase =
    activeSession.drawdownMode === 'trailing_hwm' || activeSession.drawdownMode === 'trailing_unrealized'
      ? Math.max(activeSession.startingBalance, activeSession.peakEquity || activeSession.startingBalance, totalEquity)
      : activeSession.drawdownMode === 'trailing_eod'
        ? Math.max(activeSession.startingBalance, activeSession.eodPeakEquity || activeSession.startingBalance)
        : activeSession.startingBalance;
  const maxDdFloor =
    activeSession.accountMode === 'prop_eval' && activeSession.maxDrawdownDollars > 0
      ? hwmEquityBase - activeSession.maxDrawdownDollars
      : null;
  const targetEquity =
    activeSession.accountMode === 'prop_eval' && activeSession.profitTargetDollars > 0
      ? activeSession.startingBalance + activeSession.profitTargetDollars
      : null;
  const isPropBreached =
    activeSession.accountMode === 'prop_eval' &&
    activeSession.maxDrawdownDollars > 0 &&
    maxDdFloor !== null &&
    totalEquity <= maxDdFloor;
  const isPropPassed =
    activeSession.accountMode === 'prop_eval' &&
    activeSession.profitTargetDollars > 0 &&
    netSessionPnl >= activeSession.profitTargetDollars;

  // #89 Optional Daily Max-Loss Kill Switch evaluation
  const todayEtKey = getFuturesSessionDayKey(Date.now());
  const todayRealizedPnl = activeSession.closedTrades
    .filter((t) => getFuturesSessionDayKey(t.exitTime) === todayEtKey)
    .reduce((s, t) => s + t.pnlDollars, 0);
  const todayNetPnl = todayRealizedPnl + unrealizedPnl;
  const isDailyKillLocked =
    Boolean(activeSession.dailyKillSwitchEnabled) &&
    activeSession.dailyMaxLossDollars > 0 &&
    todayNetPnl <= -Math.abs(activeSession.dailyMaxLossDollars);
  const entryLocked = isPropBreached || isDailyKillLocked;

  // #96 Funded Payout Progress & 30% Consistency Score Tracker
  const consistencyStats = (() => {
    const dayTotals = new Map<string, number>();
    for (const tr of activeSession.closedTrades) {
      const k = getFuturesSessionDayKey(tr.exitTime);
      dayTotals.set(k, (dayTotals.get(k) ?? 0) + tr.pnlDollars);
    }
    const dayVals = Array.from(dayTotals.values());
    const bestDay = dayVals.length > 0 ? Math.max(0, ...dayVals) : 0;
    const qualifyingDays = dayVals.filter((v) => v >= 200).length;
    const consistencyPct = realizedPnl > 0 ? Math.min(100, (bestDay / realizedPnl) * 100) : 0;
    const payoutTarget = activeSession.profitTargetDollars > 0 ? activeSession.profitTargetDollars : 6_000;
    const payoutProgressPct = Math.max(0, Math.min(100, (netSessionPnl / payoutTarget) * 100));
    return { bestDay, qualifyingDays, consistencyPct, payoutProgressPct, payoutTarget };
  })();

  // #95 Multi-Account Copy Execution Simulator totals
  const copyAccountsList = activeSession.copyAccounts && activeSession.copyAccounts.length > 0
    ? activeSession.copyAccounts
    : DEFAULT_COPY_ACCOUNTS;
  const enabledCopyMult = copyAccountsList.reduce((sum, ca) => sum + (ca.enabled ? ca.multiplier : 0), 0);
  const totalCopyMultiplier = 1 + enabledCopyMult;

  const updateClosedTradeJournal = (tradeId: string, patch: { setupTag?: string; note?: string }) => {
    updateActiveSession((prev) => ({
      ...prev,
      closedTrades: prev.closedTrades.map((tr) => (tr.id === tradeId ? { ...tr, ...patch } : tr)),
    }));
  };

  return (
    <div className="space-y-4">
      {renderSessionModal()}

      {/* Active Session Header Strip */}
      <section className="dc-panel px-4 py-2.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={() => setActiveSessionId(null)}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded border border-[var(--dc-border)] dc-subpanel text-xs font-medium text-slate-200 hover:border-sky-500/50 hover:text-white transition-colors whitespace-nowrap shrink-0"
          >
            <ArrowLeft className="w-3.5 h-3.5 text-sky-400" />
            <span>Sessions</span>
          </button>

          <div className="min-w-0">
            <div className="text-sm font-semibold text-slate-100 truncate">{activeSession.name}</div>
            <div className="text-[11px] font-mono tabular-nums text-slate-400">
              {activeSession.accountMode === 'prop_eval'
                ? activeSession.drawdownMode === 'trailing_eod'
                  ? 'Prop (EOD Trail)'
                  : activeSession.drawdownMode === 'trailing_hwm' || activeSession.drawdownMode === 'trailing_unrealized'
                    ? 'Prop (Trailing Unrl)'
                    : 'Prop (Static)'
                : 'Standard Cash'}{' '}
              · Comm ${activeSession.commissionPerUnit}/lot ·{' '}
              {targetEquity ? `Target $${targetEquity.toLocaleString()} · ` : ''}
              {maxDdFloor ? `Max DD Floor $${maxDdFloor.toLocaleString()}` : `Start $${activeSession.startingBalance.toLocaleString()}`}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0 flex-wrap">
          <button
            type="button"
            onClick={() => setShowFootprint((v) => !v)}
            title="Toggle Footprint clusters inside candles (off shows OHLC candlesticks only)"
            className={`px-2.5 py-1.5 rounded border text-xs font-medium whitespace-nowrap ${
              showFootprint
                ? 'border-sky-500/50 bg-sky-500/15 text-sky-300'
                : 'border-[var(--dc-border)] dc-subpanel text-slate-400 hover:text-white'
            }`}
          >
            {showFootprint ? 'Footprint: On' : 'Footprint: Off (OHLC)'}
          </button>
          <button
            type="button"
            onClick={() => setShowDomLadder((v) => !v)}
            className={`px-2.5 py-1.5 rounded border text-xs font-medium whitespace-nowrap ${
              showDomLadder
                ? 'border-sky-500/50 bg-sky-500/15 text-sky-300'
                : 'border-[var(--dc-border)] dc-subpanel text-slate-400 hover:text-white'
            }`}
          >
            {showDomLadder ? 'DOM Ladder On' : 'Show DOM Ladder'}
          </button>
          <button
            type="button"
            onClick={() => openEditModal(activeSession)}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded border border-[var(--dc-border)] dc-subpanel text-xs font-medium text-slate-300 hover:text-white whitespace-nowrap"
          >
            <Settings2 className="w-3.5 h-3.5 text-sky-400" />
            <span>Customize Session</span>
          </button>
          <button
            type="button"
            onClick={() => resetSession(activeSession.id)}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-[var(--dc-border)] dc-subpanel text-xs font-medium text-slate-400 hover:text-amber-300 whitespace-nowrap"
            title={`Reset session to $${activeSession.startingBalance.toLocaleString()}`}
          >
            <RotateCcw className="w-3 h-3" />
            <span>Reset</span>
          </button>
        </div>
      </section>

      {isPropBreached && (
        <div className="border border-rose-500/50 bg-rose-500/10 rounded-lg px-4 py-2.5 text-xs flex flex-wrap items-center justify-between gap-3">
          <span className="text-rose-300 font-semibold">
            PROP EVALUATION DRAWDOWN BREACHED — New entries locked below floor (${maxDdFloor?.toLocaleString()}). Flatten or Reset session to continue.
          </span>
          <button
            type="button"
            onClick={() => resetSession(activeSession.id)}
            className="px-3 py-1 rounded bg-rose-600 hover:bg-rose-500 text-white font-semibold"
          >
            Reset Eval Balance
          </button>
        </div>
      )}

      {isDailyKillLocked && (
        <div className="border border-amber-500/50 bg-amber-500/10 rounded-lg px-4 py-2.5 text-xs flex flex-wrap items-center justify-between gap-3">
          <span className="text-amber-300 font-semibold">
            DAILY MAX-LOSS KILL SWITCH TRIGGERED — Today&apos;s P&amp;L ({fmtMoney(todayNetPnl)}) breached your -${activeSession.dailyMaxLossDollars.toLocaleString()} daily limit.
          </span>
          <button
            type="button"
            onClick={() =>
              updateActiveSession((prev) => ({ ...prev, dailyKillSwitchEnabled: false }))
            }
            className="px-3 py-1 rounded border border-amber-500/60 bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 font-semibold"
          >
            Unlock / Disable Kill Switch
          </button>
        </div>
      )}

      {!isPropBreached && isPropPassed && (
        <div className="border border-emerald-500/50 bg-emerald-500/10 rounded-lg px-4 py-2 text-xs text-emerald-300 font-semibold">
          PROP EVALUATION PROFIT TARGET PASSED (+${netSessionPnl.toLocaleString(undefined, { maximumFractionDigits: 0 })} / +${activeSession.profitTargetDollars.toLocaleString()} target).
        </div>
      )}

      {/* 5-Metric Account, Funded Payout & Consistency Strip (#88, #95, #96) */}
      <section className="dc-panel grid grid-cols-2 lg:grid-cols-5 divide-y lg:divide-y-0 lg:divide-x divide-[var(--dc-border)] overflow-hidden">
        <div className="px-4 py-3">
          <div className="text-[11px] text-slate-500 dark:text-slate-400">Session Equity</div>
          <div className="text-base font-semibold mt-0.5 font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {fmtCurrency(totalEquity)}
          </div>
          <div className="text-[10px] text-slate-500 font-mono tabular-nums mt-0.5">
            Today {fmtMoney(todayNetPnl)} · Net {fmtMoney(netSessionPnl)}
          </div>
        </div>
        <div className="px-4 py-3">
          <div className="text-[11px] text-slate-500 dark:text-slate-400">Open Unrealized PnL</div>
          <div
            className={`text-base font-semibold mt-0.5 font-mono tabular-nums ${
              unrealizedPnl > 0 ? 'text-emerald-400' : unrealizedPnl < 0 ? 'text-rose-400' : 'text-slate-300'
            }`}
          >
            {fmtMoney(unrealizedPnl)}
          </div>
          <div className="text-[10px] text-slate-500 font-mono tabular-nums mt-0.5">
            {activeSession.positions.length} Open ({symPositions.length} {symbol}) · {symPending.length} Pending
          </div>
        </div>
        <div className="px-4 py-3">
          <div className="text-[11px] text-slate-500 dark:text-slate-400">Closed Realized PnL</div>
          <div
            className={`text-base font-semibold mt-0.5 font-mono tabular-nums ${
              realizedPnl > 0 ? 'text-emerald-400' : realizedPnl < 0 ? 'text-rose-400' : 'text-slate-300'
            }`}
          >
            {fmtMoney(realizedPnl)}
          </div>
          <div className="text-[10px] text-slate-500 font-mono tabular-nums mt-0.5">
            {executedCount} Trades · Win {winRatePct.toFixed(1)}%
          </div>
        </div>
        <div className="px-4 py-3 space-y-1">
          <div className="flex items-center justify-between text-[11px] text-slate-400">
            <span>Payout &amp; 30% Consistency</span>
            <span
              className={`font-mono font-semibold ${
                consistencyStats.consistencyPct <= 30 ? 'text-emerald-400' : 'text-amber-400'
              }`}
            >
              {consistencyStats.consistencyPct.toFixed(0)}% {consistencyStats.consistencyPct <= 30 ? 'PASS' : 'WARN'}
            </span>
          </div>
          <div className="h-1.5 rounded bg-slate-800 overflow-hidden">
            <div
              className={`h-full transition-all ${consistencyStats.consistencyPct <= 30 ? 'bg-emerald-500' : 'bg-amber-500'}`}
              style={{ width: `${consistencyStats.payoutProgressPct}%` }}
            />
          </div>
          <div className="text-[10px] text-slate-500 font-mono tabular-nums">
            Payout {consistencyStats.payoutProgressPct.toFixed(0)}% · {consistencyStats.qualifyingDays} green days (≥$200)
          </div>
        </div>
        <div className="px-4 py-3">
          <div className="flex items-center justify-between text-[11px] text-slate-400">
            <span>Copy Sim ({totalCopyMultiplier}× Scale)</span>
            <span className="text-sky-400 font-mono">${multiplier}/pt</span>
          </div>
          <div className="text-base font-semibold mt-0.5 font-mono tabular-nums text-sky-300">
            {fmtMoney(netSessionPnl * totalCopyMultiplier)}
          </div>
          <div className="flex items-center gap-1 mt-1">
            {copyAccountsList.map((ca) => (
              <button
                key={ca.id}
                type="button"
                onClick={() =>
                  updateActiveSession((prev) => {
                    const list = prev.copyAccounts && prev.copyAccounts.length ? prev.copyAccounts : DEFAULT_COPY_ACCOUNTS;
                    return {
                      ...prev,
                      copyAccounts: list.map((x) => (x.id === ca.id ? { ...x, enabled: !x.enabled } : x)),
                    };
                  })
                }
                className={`px-1.5 py-0.5 rounded text-[9.5px] font-mono border transition-colors ${
                  ca.enabled
                    ? 'border-sky-500/60 bg-sky-500/20 text-sky-200 font-semibold'
                    : 'border-[var(--dc-border)] text-slate-500 hover:text-slate-300'
                }`}
                title={`Toggle ${ca.name} (${ca.multiplier}× size multiplier)`}
              >
                {ca.name.replace('Follower ', 'C')}·{ca.multiplier}×
              </button>
            ))}
          </div>
        </div>
      </section>

      {/* Main Chart + Optional 1-Click DOM Ladder + Order Execution Ticket */}
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_324px] gap-4 items-stretch">
        <div
          className={`min-w-0 grid gap-4 items-stretch ${
            showDomLadder ? 'grid-cols-1 xl:grid-cols-[minmax(0,1fr)_360px] 2xl:grid-cols-[minmax(0,1fr)_410px]' : 'grid-cols-1'
          }`}
        >
          <div className="min-w-0">
            <OrderflowFootprintChart
              symbol={symbol}
              candles={candles}
              timeframe={timeframe}
              bucketStep={bucketStep}
              candleLimit={candleLimit}
              endTs={endTs}
              lastUpdatedMs={lastUpdatedMs}
              autoRefresh={autoRefresh}
              historyBarsCount={historyBarsCount}
              liveTicksCount={liveTicksCount}
              localCachedCount={localCachedCount}
              historySource={historySource}
              gexLevels={gexLevels}
              gexKeyLevels={gexKeyLevels}
              liveSpot={spotPrice}
              callWallNq={callWallNq}
              putWallNq={putWallNq}
              gammaFlipNq={gammaFlipNq}
              netGex={snapshot?.dealer_exposure?.net_gex ?? null}
              netDex={snapshot?.dealer_exposure?.net_dex ?? null}
              dataCoverage={mergedCoverage}
              isLoadingOlder={isLoadingOlder}
              domBids={snapshot?.orderflow?.dom_top_bids || EMPTY_LIST}
              domAsks={snapshot?.orderflow?.dom_top_asks || EMPTY_LIST}
              tradeMarkers={chartMarkers}
              priceLines={chartPriceLines}
              positionZones={paperPositionZones}
              preservePanOnEndTsChange={true}
              showFootprint={showFootprint}
              onShowFootprintChange={setShowFootprint}
              defaultColorway={activeSession.colorway}
              cloudDrawings={cloudDrawingsBySym?.[symbol]}
              cloudFixedVp={cloudFixedVpBySym?.[symbol]}
              onCloudChartStateChange={onCloudChartStateChange}
              cloudPrefs={cloudPrefs}
              onCloudPrefsChange={onCloudPrefsChange}
              timezone={timezone}
              onTimezoneChange={onTimezoneChange}
              onPriceLineChange={handleChartPriceLineChange}
              onTimeframeChange={setTimeframe}
              onBucketStepChange={setBucketStep}
              onCandleLimitChange={setCandleLimit}
              onEndTsChange={setEndTs}
              onNeedOlderHistory={handleNeedOlderHistory}
            />
          </div>

          {showDomLadder && (
            <div className="min-w-0 min-h-[700px] xl:h-[840px]">
              <VerticalDomLadder
                symbol={symbol}
                bestBid={bestBid}
                bestAsk={bestAsk}
                liveSpot={spotPrice}
                cvd={snapshot?.orderflow?.cvd || 0}
                bids={snapshot?.orderflow?.dom_top_bids || []}
                asks={snapshot?.orderflow?.dom_top_asks || []}
                callWallNq={callWallNq}
                putWallNq={putWallNq}
                gammaFlipNq={gammaFlipNq}
                absorptions={snapshot?.orderflow?.absorptions || []}
                domAnomalies={snapshot?.orderflow?.dom_anomalies || []}
                pendingOrders={symPending.map((o) => ({ id: o.id, side: o.side, qty: o.qty, price: o.limitPrice }))}
                openPositions={symPositions.map((p) => ({ id: p.id, side: p.side, qty: p.qty, entryPrice: p.entryPrice }))}
                onPlaceLimitOrder={entryLocked ? undefined : placeDomLimitOrder}
                onCancelOrder={cancelPendingOrder}
              />
            </div>
          )}
        </div>

        {/* Right Papertrade Execution Dock */}
        <aside className="dc-panel p-4 flex flex-col justify-between gap-4">
          <div className="space-y-4">
            <div className="flex items-center justify-between border-b border-[var(--dc-border)] pb-2.5">
              <div>
                <h3 className="text-sm font-semibold text-slate-100">{symbol} Order Ticket</h3>
                <p className="text-[11px] font-mono tabular-nums text-slate-400">
                  Bid {fmtPrice(bestBid)} · Ask {fmtPrice(bestAsk)}
                </p>
              </div>
              <span className="text-[11px] font-mono tabular-nums font-semibold text-sky-400">
                ${multiplier}/pt
              </span>
            </div>

            {/* Key GEX Context + Accuracy */}
            <div className="grid grid-cols-3 gap-1.5 text-[10.5px] font-mono tabular-nums border-b border-[var(--dc-border)] pb-3">
              <div className="dc-subpanel p-1.5">
                <div className="text-slate-500">CW {cwKey ? `${Math.round(cwKey.confidence_pct)}%` : ''}</div>
                <div className="text-emerald-400 font-semibold">{fmtPrice(callWallNq)}</div>
              </div>
              <div className="dc-subpanel p-1.5">
                <div className="text-slate-500">Flip {flipKey ? `${Math.round(flipKey.confidence_pct)}%` : ''}</div>
                <div className="text-amber-400 font-semibold">{fmtPrice(gammaFlipNq)}</div>
              </div>
              <div className="dc-subpanel p-1.5">
                <div className="text-slate-500">PW {pwKey ? `${Math.round(pwKey.confidence_pct)}%` : ''}</div>
                <div className="text-rose-400 font-semibold">{fmtPrice(putWallNq)}</div>
              </div>
            </div>

            {/* Order Type */}
            <div className="grid grid-cols-2 gap-1 p-0.5 dc-subpanel text-xs">
              {(['MARKET', 'LIMIT'] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => {
                    setOrderType(t);
                    if (t === 'LIMIT' && !limitPriceStr && spotPrice > 0) {
                      setLimitPriceStr(spotPrice.toFixed(2));
                    }
                  }}
                  className={`py-1.5 rounded font-medium transition-colors ${
                    orderType === t ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {t === 'MARKET' ? 'Market' : 'Limit Order'}
                </button>
              ))}
            </div>

            {/* Contracts / Qty */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <span className="text-slate-400">Size (Contracts / Lots)</span>
                <div className="flex items-center gap-1 font-mono">
                  {[1, 2, 5, 10].map((q) => (
                    <button
                      key={q}
                      type="button"
                      onClick={() => setQty(q)}
                      className={`px-2 py-0.5 rounded text-[11px] ${
                        qty === q ? 'bg-sky-600 text-white' : 'dc-subpanel text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {q}
                    </button>
                  ))}
                </div>
              </div>
              <input
                type="number"
                min={0.01}
                step={symbol === 'BTC' ? 0.1 : 1}
                value={qty}
                onChange={(e) => setQty(Number(e.target.value))}
                aria-label="Order quantity"
                className="w-full px-3 py-1.5 rounded border border-[var(--dc-border)] bg-[#0d1118] text-xs font-mono text-slate-100"
              />
            </div>

            {orderType === 'LIMIT' && (
              <div className="space-y-1">
                <label className="text-xs text-slate-400 block">Limit Entry Price</label>
                <input
                  type="number"
                  step="0.25"
                  value={limitPriceStr}
                  onChange={(e) => setLimitPriceStr(e.target.value)}
                  placeholder={spotPrice > 0 ? spotPrice.toFixed(2) : 'Price'}
                  className="w-full px-3 py-1.5 rounded border border-[var(--dc-border)] bg-[#0d1118] text-xs font-mono text-slate-100"
                />
              </div>
            )}

            {/* Manual Static SL & Multi-TP Brackets (#91 - never auto-moves) */}
            <div className="grid grid-cols-3 gap-2">
              <div className="space-y-1">
                <label className="text-[10.5px] text-rose-400 flex items-center justify-between">
                  <span>SL (pts)</span>
                  <span className="font-mono">-${estRiskDollars.toFixed(0)}</span>
                </label>
                <input
                  type="number"
                  min={0}
                  step="0.5"
                  value={slPtsStr}
                  onChange={(e) => setSlPtsStr(e.target.value)}
                  className="w-full px-2 py-1.5 rounded border border-[var(--dc-border)] bg-[#0d1118] text-xs font-mono text-slate-100"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[10.5px] text-cyan-400 flex items-center justify-between">
                  <span>TP1 (pts)</span>
                  <span className="font-mono">+${estRewardDollars.toFixed(0)}</span>
                </label>
                <input
                  type="number"
                  min={0}
                  step="0.5"
                  value={tpPtsStr}
                  onChange={(e) => setTpPtsStr(e.target.value)}
                  className="w-full px-2 py-1.5 rounded border border-[var(--dc-border)] bg-[#0d1118] text-xs font-mono text-slate-100"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[10.5px] text-emerald-400 block">TP2 (opt)</label>
                <input
                  type="number"
                  min={0}
                  step="0.5"
                  value={tp2PtsStr}
                  onChange={(e) => setTp2PtsStr(e.target.value)}
                  placeholder="Off"
                  className="w-full px-2 py-1.5 rounded border border-[var(--dc-border)] bg-[#0d1118] text-xs font-mono text-slate-100"
                />
              </div>
            </div>

            {/* Execution Buttons */}
            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                disabled={spotPrice <= 0 || entryLocked}
                onClick={() => submitOrder('BUY')}
                className="py-2.5 px-3 rounded bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-xs font-semibold transition-colors font-mono tabular-nums"
              >
                {orderType === 'MARKET' ? `Buy @ ${fmtPrice(bestAsk)}` : 'Place Buy Limit'}
              </button>
              <button
                type="button"
                disabled={spotPrice <= 0 || entryLocked}
                onClick={() => submitOrder('SELL')}
                className="py-2.5 px-3 rounded bg-rose-600 hover:bg-rose-500 disabled:opacity-40 text-white text-xs font-semibold transition-colors font-mono tabular-nums"
              >
                {orderType === 'MARKET' ? `Sell @ ${fmtPrice(bestBid)}` : 'Place Sell Limit'}
              </button>
            </div>
          </div>

          {/* Active Position Quick Card + Interactive Multi-TP & Manual Partial Controls (#91) */}
          <div className="border-t border-[var(--dc-border)] pt-3 space-y-2.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-slate-200">{symbol} Open Position</span>
              {symPositions.length > 0 && (
                <button
                  type="button"
                  onClick={flattenSymbol}
                  className="text-[11px] text-rose-400 hover:text-rose-300 font-medium"
                >
                  Flatten All
                </button>
              )}
            </div>

            {symPositions.length === 0 ? (
              <div className="dc-subpanel p-3 text-[11px] text-slate-400 leading-relaxed">
                No open {symbol} position. Buy or Sell above to spawn draggable green TP and red SL lines right on the chart.
              </div>
            ) : (
              <div className="space-y-2 max-h-80 overflow-y-auto">
                {symPositions.map((pos) => {
                  const mark =
                    pos.side === 'LONG' ? (bestBid > 0 ? bestBid : spotPrice) : bestAsk > 0 ? bestAsk : spotPrice;
                  const pts = mark > 0 ? (pos.side === 'LONG' ? mark - pos.entryPrice : pos.entryPrice - mark) : 0;
                  const uPnl = pts * pos.qty * multiplier;
                  const defaultSlOffset = Math.max(Number(slPtsStr) || activeSession.defaultSlPts || 20, 5);
                  const tpList: MultiTpLevel[] =
                    pos.tpLevels && pos.tpLevels.length > 0
                      ? pos.tpLevels
                      : pos.tpPrice !== null
                        ? [{ id: 'tp1', price: pos.tpPrice, closePct: 100, hit: false, label: 'TP1' }]
                        : [];

                  return (
                    <div key={pos.id} className="dc-subpanel p-2.5 space-y-2 text-xs font-mono tabular-nums">
                      <div className="flex items-center justify-between">
                        <span className={pos.side === 'LONG' ? 'text-emerald-400 font-bold' : 'text-rose-400 font-bold'}>
                          {pos.side} ×{pos.qty} @ {fmtPrice(pos.entryPrice)}
                        </span>
                        <span className={uPnl >= 0 ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                          {fmtMoney(uPnl)}
                        </span>
                      </div>

                      {/* Manual SL Editor */}
                      <div className="space-y-0.5 text-[10.5px]">
                        <div className="flex items-center justify-between text-rose-400 font-sans">
                          <span>SL Line (Manual Only)</span>
                          {pos.slPrice === null && (
                            <button
                              type="button"
                              onClick={() =>
                                updatePositionBracket(
                                  pos.id,
                                  'slPrice',
                                  Number(
                                    (pos.side === 'LONG'
                                      ? pos.entryPrice - defaultSlOffset
                                      : pos.entryPrice + defaultSlOffset
                                    ).toFixed(2),
                                  ),
                                )
                              }
                              className="text-[10px] underline hover:no-underline"
                            >
                              + Add SL
                            </button>
                          )}
                        </div>
                        <input
                          type="number"
                          step="0.25"
                          value={pos.slPrice ?? ''}
                          placeholder="None"
                          onChange={(e) => {
                            const v = Number(e.target.value);
                            updatePositionBracket(pos.id, 'slPrice', e.target.value === '' || !Number.isFinite(v) ? null : v);
                          }}
                          className="w-full px-2 py-1 rounded border border-rose-500/30 bg-[#0b0e14] text-rose-300"
                        />
                      </div>

                      {/* Multi-TP Levels (#91) */}
                      <div className="space-y-1 text-[10.5px]">
                        <div className="flex items-center justify-between text-emerald-400 font-sans">
                          <span>Take Profits ({tpList.filter((t) => !t.hit).length} active)</span>
                          <button
                            type="button"
                            onClick={() => addPositionTpLevel(pos.id)}
                            className="text-[10px] underline hover:no-underline"
                          >
                            + Add TP
                          </button>
                        </div>
                        {tpList.map((tp, tidx) => (
                          <div key={tp.id} className="grid grid-cols-[38px_1fr_46px_20px] gap-1 items-center">
                            <span className={tp.hit ? 'text-slate-500 line-through' : 'text-emerald-400 font-semibold'}>
                              {tp.label || `TP${tidx + 1}`}
                            </span>
                            <input
                              type="number"
                              step="0.25"
                              disabled={Boolean(tp.hit)}
                              value={tp.price}
                              onChange={(e) => {
                                const v = Number(e.target.value);
                                if (Number.isFinite(v) && v > 0) updatePositionTpLevel(pos.id, tp.id, { price: v });
                              }}
                              className="w-full px-1.5 py-0.5 rounded border border-emerald-500/30 bg-[#0b0e14] text-emerald-300 disabled:opacity-40"
                            />
                            <input
                              type="number"
                              min={10}
                              max={100}
                              step={5}
                              disabled={Boolean(tp.hit)}
                              value={tp.closePct}
                              onChange={(e) => {
                                const v = Math.max(5, Math.min(100, Number(e.target.value) || 50));
                                updatePositionTpLevel(pos.id, tp.id, { closePct: v });
                              }}
                              title="% of position to close at this TP"
                              className="w-full px-1 py-0.5 rounded border border-[var(--dc-border)] bg-[#0b0e14] text-slate-300 text-center disabled:opacity-40"
                            />
                            <button
                              type="button"
                              onClick={() => removePositionTpLevel(pos.id, tp.id)}
                              className="text-slate-500 hover:text-rose-400 text-center"
                              title="Remove TP level"
                            >
                              ×
                            </button>
                          </div>
                        ))}
                      </div>

                      {/* TradingView-style Manual Partial Close Buttons (#91) */}
                      <div className="flex items-center gap-1 pt-0.5 font-sans">
                        <span className="text-[10px] text-slate-400 mr-0.5">Partial:</span>
                        {[0.25, 0.5, 0.75].map((frac) => (
                          <button
                            key={frac}
                            type="button"
                            onClick={() => closePosition(pos.id, frac)}
                            className="px-1.5 py-0.5 rounded border border-emerald-500/35 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-300 text-[10px]"
                          >
                            {Math.round(frac * 100)}%
                          </button>
                        ))}
                      </div>

                      <div className="flex items-center gap-1 text-[10px] text-slate-400 font-sans">
                        <MoveVertical className="w-3 h-3 text-sky-400 shrink-0" />
                        <span>Drag green TP / red SL lines on chart manually</span>
                      </div>

                      <div className="flex items-center gap-1.5 pt-0.5">
                        <button
                          type="button"
                          onClick={() => moveSlToBreakeven(pos.id)}
                          className="flex-1 inline-flex items-center justify-center gap-1 py-1 rounded border border-[var(--dc-border)] hover:border-sky-500/50 text-[10.5px] text-slate-300 font-sans"
                        >
                          <ShieldCheck className="w-3 h-3 text-sky-400" />
                          <span>Move SL to BE</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => closePosition(pos.id, 1)}
                          className="px-2.5 py-1 rounded bg-slate-800 hover:bg-rose-600/80 text-white text-[10.5px] font-sans"
                        >
                          Close
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </aside>
      </div>

      {/* Clean Bottom Tabbed Ledger */}
      <section className="dc-panel overflow-hidden">
        <div className="px-4 py-2.5 border-b border-[var(--dc-border)] flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-xs">
            <button
              type="button"
              onClick={() => setBottomTab('open')}
              className={`px-3 py-1 rounded font-medium transition-colors ${
                bottomTab === 'open' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Open &amp; Pending ({activeSession.positions.length + activeSession.pendingOrders.length})
            </button>
            <button
              type="button"
              onClick={() => setBottomTab('ledger')}
              className={`px-3 py-1 rounded font-medium transition-colors ${
                bottomTab === 'ledger' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Executed Trade Log ({activeSession.closedTrades.length})
            </button>
          </div>
        </div>

        {bottomTab === 'open' ? (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left border-collapse">
              <thead className="bg-[#111622] text-slate-400 border-b border-[var(--dc-border)]">
                <tr>
                  <th className="py-2 px-4 font-medium">Type</th>
                  <th className="py-2 px-4 font-medium">Market</th>
                  <th className="py-2 px-4 font-medium">Side</th>
                  <th className="py-2 px-4 font-medium text-right">Qty</th>
                  <th className="py-2 px-4 font-medium text-right">Entry / Limit</th>
                  <th className="py-2 px-4 font-medium text-right">SL / TP</th>
                  <th className="py-2 px-4 font-medium text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--dc-border)] font-mono tabular-nums">
                {activeSession.positions.length === 0 && activeSession.pendingOrders.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-6 text-center font-sans text-slate-500">
                      No open positions or working limit orders across any market.
                    </td>
                  </tr>
                ) : (
                  <>
                    {activeSession.positions.map((pos) => (
                      <tr key={pos.id} className="hover:bg-slate-800/30">
                        <td className="py-2 px-4 text-sky-400">POSITION</td>
                        <td className="py-2 px-4 font-semibold text-slate-100">{pos.symbol}</td>
                        <td className={`py-2 px-4 font-semibold ${pos.side === 'LONG' ? 'text-emerald-400' : 'text-rose-400'}`}>
                          {pos.side}
                        </td>
                        <td className="py-2 px-4 text-right">{pos.qty}</td>
                        <td className="py-2 px-4 text-right">{fmtPrice(pos.entryPrice)}</td>
                        <td className="py-2 px-4 text-right text-slate-400">
                          <span className="text-rose-400">{pos.slPrice ? fmtPrice(pos.slPrice) : '—'}</span>
                          {' / '}
                          <span className="text-emerald-400">{pos.tpPrice ? fmtPrice(pos.tpPrice) : '—'}</span>
                        </td>
                        <td className="py-2 px-4 text-right">
                          <button
                            type="button"
                            onClick={() => closePosition(pos.id)}
                            className="px-2 py-0.5 rounded bg-rose-600/20 hover:bg-rose-600 text-rose-300 hover:text-white text-[11px] font-sans"
                          >
                            Close
                          </button>
                        </td>
                      </tr>
                    ))}
                    {activeSession.pendingOrders.map((ord) => (
                      <tr key={ord.id} className="hover:bg-slate-800/30">
                        <td className="py-2 px-4 text-amber-400">LIMIT</td>
                        <td className="py-2 px-4 font-semibold text-slate-100">{ord.symbol}</td>
                        <td className={`py-2 px-4 font-semibold ${ord.side === 'BUY' ? 'text-emerald-400' : 'text-rose-400'}`}>
                          {ord.side}
                        </td>
                        <td className="py-2 px-4 text-right">{ord.qty}</td>
                        <td className="py-2 px-4 text-right">{fmtPrice(ord.limitPrice)}</td>
                        <td className="py-2 px-4 text-right text-slate-400">
                          ±{ord.slPts} / ±{ord.tpPts} pts
                        </td>
                        <td className="py-2 px-4 text-right">
                          <button
                            type="button"
                            onClick={() =>
                              updateActiveSession((prev) => ({
                                ...prev,
                                pendingOrders: prev.pendingOrders.filter((o) => o.id !== ord.id),
                              }))
                            }
                            aria-label="Cancel pending limit order"
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[var(--dc-border)] text-slate-400 hover:text-rose-400 text-[11px] font-sans"
                          >
                            <X className="w-3 h-3" /> Cancel
                          </button>
                        </td>
                      </tr>
                    ))}
                  </>
                )}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="space-y-3">
            {/* Per-Session Quick Analytics Strip */}
            {(() => {
              const trades = activeSession.closedTrades;
              const gw = trades.filter((t) => t.pnlDollars > 0).reduce((s, t) => s + t.pnlDollars, 0);
              const gl = trades.filter((t) => t.pnlDollars < 0).reduce((s, t) => s + Math.abs(t.pnlDollars), 0);
              const pf = gl > 0 ? (gw / gl).toFixed(2) : gw > 0 ? '∞' : '—';
              const avgPnl = trades.length ? realizedPnl / trades.length : 0;
              const totComm = trades.reduce((s, t) => s + (t.commission || 0), 0);
              return (
                <div className="grid grid-cols-2 sm:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-[var(--dc-border)] border-b border-[var(--dc-border)] bg-[#0b0e14]/50 text-xs font-mono tabular-nums">
                  <div className="px-4 py-2">
                    <span className="text-[10px] text-slate-400 font-sans block">Session Profit Factor</span>
                    <span className="font-semibold text-sky-400">{pf}</span>
                  </div>
                  <div className="px-4 py-2">
                    <span className="text-[10px] text-slate-400 font-sans block">Avg PnL / Trade</span>
                    <span className={`font-semibold ${avgPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                      {fmtMoney(avgPnl)}
                    </span>
                  </div>
                  <div className="px-4 py-2">
                    <span className="text-[10px] text-slate-400 font-sans block">Gross Win / Loss</span>
                    <span className="font-semibold">
                      <span className="text-emerald-400">+${gw.toFixed(0)}</span> /{' '}
                      <span className="text-rose-400">-${gl.toFixed(0)}</span>
                    </span>
                  </div>
                  <div className="px-4 py-2">
                    <span className="text-[10px] text-slate-400 font-sans block">Commissions Paid</span>
                    <span className="font-semibold text-amber-400">-${totComm.toFixed(2)}</span>
                  </div>
                </div>
              );
            })()}
            <div className="overflow-x-auto max-h-72 overflow-y-auto">
              <table className="w-full text-xs text-left border-collapse">
                <thead className="bg-[#111622] text-slate-400 border-b border-[var(--dc-border)] sticky top-0">
                  <tr>
                    <th className="py-2 px-4 font-medium">Exit Time ({getTimezoneSuffix(timezone)})</th>
                    <th className="py-2 px-4 font-medium">Market</th>
                    <th className="py-2 px-4 font-medium">Side</th>
                    <th className="py-2 px-4 font-medium text-right">Qty</th>
                    <th className="py-2 px-4 font-medium text-right">Entry</th>
                    <th className="py-2 px-4 font-medium text-right">Exit</th>
                    <th className="py-2 px-4 font-medium">Reason</th>
                    <th className="py-2 px-4 font-medium text-right">Realized PnL</th>
                    <th className="py-2 px-4 font-medium">Setup Tag</th>
                    <th className="py-2 px-4 font-medium">Note</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--dc-border)] font-mono tabular-nums">
                  {activeSession.closedTrades.length === 0 ? (
                    <tr>
                      <td colSpan={10} className="py-6 text-center font-sans text-slate-500">
                        No closed paper trades yet in this session.
                      </td>
                    </tr>
                  ) : (
                    activeSession.closedTrades.map((tr) => (
                      <tr key={tr.id} className="hover:bg-slate-800/30">
                        <td className="py-2 px-4 text-slate-400">{formatZoneStamp(tr.exitTime, timezone)}</td>
                        <td className="py-2 px-4 font-semibold text-slate-100">{tr.symbol}</td>
                        <td className={`py-2 px-4 font-semibold ${tr.side === 'LONG' ? 'text-emerald-400' : 'text-rose-400'}`}>
                          {tr.side}
                        </td>
                        <td className="py-2 px-4 text-right">{tr.qty}</td>
                        <td className="py-2 px-4 text-right">{fmtPrice(tr.entryPrice)}</td>
                        <td className="py-2 px-4 text-right">{fmtPrice(tr.exitPrice)}</td>
                        <td className="py-2 px-4 text-slate-400">{tr.reason}</td>
                        <td
                          className={`py-2 px-4 text-right font-semibold ${
                            tr.pnlDollars >= 0 ? 'text-emerald-400' : 'text-rose-400'
                          }`}
                        >
                          {fmtMoney(tr.pnlDollars)}
                        </td>
                        <td className="py-1.5 px-3 font-sans">
                          <select
                            value={tr.setupTag || 'Untagged'}
                            onChange={(e) => updateClosedTradeJournal(tr.id, { setupTag: e.target.value })}
                            className="px-1.5 py-0.5 rounded border border-[var(--dc-border)] bg-[#0d1118] text-[11px] text-sky-300"
                          >
                            {PAPER_SETUP_TAGS.map((tg) => (
                              <option key={tg} value={tg}>
                                {tg}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td className="py-1.5 px-3 font-sans">
                          <input
                            type="text"
                            value={tr.note || ''}
                            placeholder="Note..."
                            onChange={(e) => updateClosedTradeJournal(tr.id, { note: e.target.value })}
                            className="w-28 px-1.5 py-0.5 rounded border border-[var(--dc-border)] bg-[#0d1118] text-[11px] text-slate-200 focus:outline-none focus:border-sky-500"
                          />
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>

            {activeSession.closedTrades.length > 0 && (
              <div className="px-4 pb-4">
                <TradeAnalyticsPanel
                  trades={activeSession.closedTrades.map((tr) => ({
                    id: tr.id,
                    symbol: tr.symbol,
                    side: tr.side,
                    qty: tr.qty,
                    entryTime: tr.entryTime,
                    exitTime: tr.exitTime,
                    entryPrice: tr.entryPrice,
                    exitPrice: tr.exitPrice,
                    pnlDollars: tr.pnlDollars,
                    pnlPoints: tr.pnlPoints,
                    commission: tr.commission,
                    reason: tr.reason,
                    setupTag: tr.setupTag,
                    note: tr.note,
                  }))}
                  title={`${activeSession.name} — Trade Journal Analytics & Export`}
                  timezone={timezone}
                  exportFilenamePrefix={`papertrade-${activeSession.defaultSymbol.toLowerCase()}`}
                />
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
