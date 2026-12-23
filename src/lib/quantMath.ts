export interface OptionRow {
  option_symbol: string;
  expiration: string;
  right: 'C' | 'P';
  strike: number;
  bid: number;
  ask: number;
  last: number;
  mid: number;
  volume: number;
  open_interest: number;
  iv: number;
  delta: number;
  gamma: number;
  vega?: number;
  theta?: number;
  vanna: number;
  charm: number;
}

export type GexLevelStatus = 'ACTIVE' | 'TESTING' | 'ABSORBED';
export type GexExpiryFilter = 'all' | '0dte' | 'weekly';
export type ChartTimezone = 'ET' | 'UTC' | 'LOC';
export type DrawdownMode = 'static' | 'trailing_hwm' | 'trailing_unrealized' | 'trailing_eod';
export type FillAssumption = 'conservative' | 'polarity' | 'optimistic';
export type CmeFeedAdapterId = 'auto' | 'hyperliquid' | 'ninjatrader';

export interface ChartOverlaySeries {
  id: string;
  label: string;
  color: string;
  pane: 'overlay' | 'sub';
  style?: 'solid' | 'dashed';
  points: Array<{ t: number; v: number }>;
}

export interface CmeFeedStatusResponse {
  activeAdapter: CmeFeedAdapterId;
  effectiveSource: string;
  ninjatrader: {
    host: string;
    port: number;
    connected: boolean;
    detail: string;
  };
  fallback: {
    detail: string;
  };
  updatedAt: number;
}

export interface DomAnomalyAlert {
  id: string;
  kind: 'ICEBERG' | 'SPOOF';
  side: 'BID' | 'ASK';
  price: number;
  size: number;
  count: number;
  time: number;
  detail: string;
}

export interface DepthHistoryFrame {
  t: number;
  bids: Array<[number, number]>;
  asks: Array<[number, number]>;
}

export interface IntradayGexMigrationPoint {
  t: number;
  spot: number;
  call_wall: number | null;
  put_wall: number | null;
  gamma_flip: number | null;
  net_gex: number;
  net_dex: number;
}

export interface GexStrikeRow {
  strike: number;
  nq_strike: number;
  call_oi: number;
  put_oi: number;
  gex: number;
  dex: number;
  call_gex?: number;
  put_gex?: number;
  call_dex?: number;
  put_dex?: number;
  vanna?: number;
  charm?: number;
  speed?: number;
  vega?: number;
  theta?: number;
  delta?: number;
  gamma?: number;
  gex_confidence_pct?: number;
  dex_confidence_pct?: number;
  overall_confidence_pct?: number;
  confidence_reason?: string;
  status?: GexLevelStatus;
  tests_count?: number;
  first_hit_ts?: number | null;
  absorbed_at_ts?: number | null;
}

export interface ExpiryGexStackRow {
  strike: number;
  nq_strike: number;
  dte0_gex: number;
  weekly_gex: number;
  monthly_gex: number;
  total_gex: number;
}

export interface CrossBasisPoint {
  t: number;
  future_px: number;
  etf_px: number;
  basis_pts: number;
}

export interface FeedTelemetryPoint {
  t: number;
  rtt_ms: number;
  jitter_ms: number;
  reconnects: number;
}

export interface MultiTpLevel {
  id: string;
  price: number;
  closePct: number;
  hit?: boolean;
  label?: string;
}

export interface GexKeyLevel {
  kind: 'CALL_WALL' | 'PUT_WALL' | 'GAMMA_FLIP' | 'MAJOR_GEX';
  strike: number;
  underlying_strike: number;
  gex: number;
  dex: number;
  confidence_pct: number;
  status: GexLevelStatus;
  tests_count: number;
  first_hit_ts: number | null;
  absorbed_at_ts: number | null;
  volume_at_level: number;
}

export type GexFeedMode = 'static' | 'delayed' | 'both';

export interface PremarketStaticBaseline {
  et_session_date: string;
  captured_at_iso: string;
  captured_at_ms: number;
  captured_phase: 'PREMARKET_SETTLED' | 'INTRADAY_ANCHOR';
  spot_at_capture: number;
  net_gex: number;
  net_dex: number;
  call_wall_underlying: number | null;
  put_wall_underlying: number | null;
  gamma_flip_underlying: number | null;
  call_wall_nq: number | null;
  put_wall_nq: number | null;
  gamma_flip_nq: number | null;
  gex_key_levels: GexKeyLevel[];
  gex_levels_top: GexStrikeRow[];
  gex_surface: GexSurfacePoint[];
}

export interface ChartPriceLine {
  id?: string;
  price: number;
  label: string;
  subtitle?: string;
  color: string;
  dashed?: boolean;
  draggable?: boolean;
  kind?: 'ENTRY' | 'TP' | 'SL' | 'LIMIT' | 'STOP';
  positionId?: string;
}

export interface GexSurfacePoint {
  expiration: string;
  dte_days: number;
  strike: number;
  nq_strike: number;
  call_oi: number;
  put_oi: number;
  net_gex: number;
  net_dex?: number;
  iv: number;
}

export type OrderflowTimeframe = '1s' | '5s' | '15s' | '30s' | '1m' | '5m' | '15m' | '30m' | '1h' | '4h' | '1d' | '1w' | '1M';

export interface OrderflowCandleLevel {
  price: number;
  bidVol: number;
  askVol: number;
  totalVol: number;
  delta: number;
  imbalance: 'BUY_IMB' | 'SELL_IMB' | null;
  absorption: 'BID_ABSORPTION' | 'ASK_ABSORPTION' | null;
  absorptionVol?: number;
  absorptionConfidence?: number;
}

export interface OrderflowCandle {
  t: number;
  T: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  n: number;
  delta: number;
  bidVol?: number;
  askVol?: number;
  maxDelta?: number;
  minDelta?: number;
  pocPrice: number;
  absorptionCount: number;
  isExactFootprint: boolean;
  hasSubBarProfile?: boolean;
  hasExchangeDelta?: boolean;
  levels: OrderflowCandleLevel[];
}

export interface VixCorrelationPoint {
  t: number;
  price: number;
  vix: number;
}

export interface VixCorrelationData {
  symbol: string;
  yahoo_symbol: string;
  range: '1d' | '5d' | '1mo' | '3mo';
  interval: string;
  pearson_r: number | null;
  sample_count: number;
  current_price: number;
  current_vix: number;
  asset_change_pct: number;
  vix_change_pct: number;
  points: VixCorrelationPoint[];
}

export interface BasisHistoryPoint {
  t: number;
  future_px: number;
  proxy_px: number;
  etf_px: number;
  basis_pts: number;
  basis_pct: number;
}

export interface BasisHistoryResponse {
  symbol: string;
  future_symbol: string;
  proxy_symbol: string;
  etf_symbol: string;
  timeframe: '1m' | '5m' | '15m' | '1h' | '1d';
  current_ratio: number;
  current_basis_pts: number;
  mean_basis_pts: number;
  min_basis_pts: number;
  max_basis_pts: number;
  z_score: number;
  points: BasisHistoryPoint[];
}

export interface GexVaultSessionDay {
  date: string;
  ts: number;
  spot: number;
  net_gex: number;
  net_dex: number;
  call_wall_nq: number | null;
  put_wall_nq: number | null;
  gamma_flip_nq: number | null;
  gex_levels_top: GexStrikeRow[];
}

export interface GexVaultHistoryResponse {
  symbol: string;
  days: number;
  vault_total_snapshots: number;
  vault_earliest_iso: string | null;
  recorded_days: GexVaultSessionDay[];
}

export type GexZoneCaptureSource =
  | '1s'
  | 'chain_refresh'
  | 'candle_mid'
  | 'candle_close'
  | 'vault'
  | 'deribit'
  | 'eod_archive'
  | 'alpaca_5m';

export interface GexZoneStrikeLevel {
  s: number;
  g: number;
  d?: number;
  cg?: number;
  pg?: number;
  cd?: number;
  pd?: number;
}

export interface GexZoneFrame {
  t: number;
  feed: '15M' | 'DAILY';
  source: GexZoneCaptureSource;
  spot: number;
  net_gex: number;
  net_dex?: number;
  call_wall_nq: number | null;
  put_wall_nq: number | null;
  gamma_flip_nq: number | null;
  dex_call_wall_nq?: number | null;
  dex_put_wall_nq?: number | null;
  strikes: GexZoneStrikeLevel[];
}

export interface GexZonesHistoryResponse {
  symbol: string;
  days: number;
  timeframe_ms: number;
  total_frames_recorded: number;
  earliest_iso: string | null;
  frames: GexZoneFrame[];
}


export interface DataCoverageMetadata {
  orderflow_ticks: {
    count: number;
    earliest_iso: string | null;
    latest_iso: string | null;
    span_hours: number;
    archive_note: string;
  };
  candles: {
    source: string;
    cached_bars_total: number;
    earliest_iso: string | null;
    latest_iso: string | null;
    horizon_note: string;
    by_tf: Record<string, { bars: number; earliest_iso: string | null; latest_iso: string | null }>;
  };
  gex: {
    strikes: number;
    surface_nodes: number;
    expirations: number;
    earliest_exp: string | null;
    latest_exp: string | null;
    mode: string;
    vault_snapshots?: number;
    vault_earliest_iso?: string | null;
    vol_archive_note?: string;
  };
  dex: {
    strikes: number;
    contracts: number;
    expirations: number;
    earliest_exp: string | null;
    latest_exp: string | null;
    mode: string;
  };
  vix_corr: {
    source: string;
    max_range: string;
  };
}

export interface GexTimelinePoint {
  date: string;
  t: number;
  spot: number;
  vix: number;
  vxn: number;
  vvix: number;
  rv20: number;
  em_pct: number;
  em_points: number;
  upper_1sd: number;
  lower_1sd: number;
  regime: string;
  vault_net_gex: number | null;
  vault_call_wall: number | null;
  vault_put_wall: number | null;
  vault_gamma_flip: number | null;
}

export interface GexTimelineResponse {
  symbol: string;
  yahoo_symbol: string;
  days: number;
  vol_source_label: string;
  earliest_spot_date: string | null;
  earliest_vol_date: string | null;
  vault_count: number;
  vault_earliest_iso: string | null;
  points: GexTimelinePoint[];
}

export interface HistoricalGexLookup {
  symbol: string;
  requested_ts: number;
  resolved_iso: string;
  mode: 'vault_exact' | 'eod_archive' | 'deribit_flow' | 'cboe_vol_archive' | 'cboe_vol_only';
  source_label: string;
  spot: number;
  vix: number;
  vxn_proxy: number;
  vvix: number;
  em_1sd: number;
  upper_1sd: number;
  lower_1sd: number;
  net_gex: number | null;
  net_dex: number | null;
  call_wall_nq: number | null;
  put_wall_nq: number | null;
  gamma_flip_nq: number | null;
  regime: string;
  gex_levels_top: GexStrikeRow[];
  gex_surface: GexSurfacePoint[];
  note: string;
}

export interface HistoricalGreekProfile {
  ts: number;
  date: string;
  mode: 'vault_exact' | 'eod_archive' | 'deribit_flow' | 'cboe_vol_bsm' | 'cboe_vol_only';
  source_label: string;
  spot: number;
  vix: number;
  iv_pct: number;
  vvix: number;
  rv20: number;
  em_1sd: number;
  upper_1sd: number;
  lower_1sd: number;
  net_gex: number | null;
  net_dex: number | null;
  net_vanna: number | null;
  net_charm: number | null;
  net_vega: number | null;
  net_theta: number | null;
  call_wall_nq: number | null;
  put_wall_nq: number | null;
  gamma_flip_nq: number | null;
  regime: string;
  atm_delta: number;
  atm_gamma: number;
  atm_vega: number;
  atm_theta: number;
  atm_vanna: number;
  atm_charm: number;
  strike_rows: GexStrikeRow[];
}

export interface BacktestTimeframeWindow {
  timeframe: OrderflowTimeframe;
  supported: boolean;
  earliest_date: string | null;
  latest_date: string | null;
  max_lookback_days: number;
  has_footprint: boolean;
  source_note: string;
}

export interface BacktestAvailabilityResponse {
  symbol: string;
  yahoo_symbol: string;
  is_crypto: boolean;
  point_multiplier: number;
  available_days: string[];
  earliest_date: string | null;
  latest_date: string | null;
  vault_days: string[];
  deribit_earliest_date: string | null;
  cboe_vol_earliest_date: string | null;
  cached_backtest_days: string[];
  timeframes: BacktestTimeframeWindow[];
  greeks_days?: string[];
  volume_days?: string[];
  orderflow_days?: string[];
  matched_days?: string[];
  greeks_earliest_date?: string | null;
  volume_earliest_date?: string | null;
  orderflow_earliest_date?: string | null;
  matched_count?: number;
  free_data_note?: string;
}

export interface BacktestDataSummary {
  total_bars: number;
  exact_footprint_bars: number;
  proxy_footprint_bars: number;
  exchange_delta_bars: number;
  sub_bar_profile_bars: number;
  ohlcv_only_bars: number;
  greeks_days_total: number;
  greeks_days_vault_exact: number;
  greeks_days_eod_archive: number;
  greeks_days_deribit_flow: number;
  greeks_days_vol_only: number;
  intraday_gex_frames: number;
  alpaca_5m_frames: number;
  live_recorded_frames: number;
  depth_frames: number;
  has_dukascopy_ticks: boolean;
  has_alpaca_iex_ticks: boolean;
  has_binance_agg_trades: boolean;
}

export interface BacktestSessionResponse {
  symbol: string;
  start_date: string;
  end_date: string;
  timeframe: OrderflowTimeframe;
  bucket_size: number;
  point_multiplier: number;
  candles: OrderflowCandle[];
  greeks_timeline: HistoricalGreekProfile[];
  intraday_gex_frames?: GexZoneFrame[];
  depth_frames?: DepthHistoryFrame[];
  data_summary?: BacktestDataSummary;
  storage_note: string;
  history_source: string;
}

export function getTickSize(symbol: string): number {
  const s = String(symbol || 'NQ').toUpperCase().replace(/[^A-Z]/g, '');
  if (s.startsWith('NQ') || s.startsWith('ES')) return 0.25;
  if (s.startsWith('GC') || s.startsWith('GOLD') || s.startsWith('XAU')) return 0.1;
  if (s.startsWith('BTC')) return 1;
  return 0.25;
}

export interface TradeSnapshotContext {
  poc?: number | null;
  vah?: number | null;
  val?: number | null;
  vwap?: number | null;
  delta?: number | null;
  cvd?: number | null;
  ema9?: number | null;
  ema21?: number | null;
  rsi14?: number | null;
  callWall?: number | null;
  putWall?: number | null;
  gammaFlip?: number | null;
  firedRules?: string[];
}

export interface AiTradeReviewItem {
  tradeId: string;
  verdict: 'GOOD' | 'MIXED' | 'MISTAKE';
  whatYouDidRight: string;
  whatWentWrong: string;
  fix: string;
}

export interface AiRunReview {
  generatedAt: number;
  overallSummary: string;
  strengths: string[];
  mistakesToFix: string[];
  tradeReviews: AiTradeReviewItem[];
}

export interface BacktestTrade {
  id: string;
  side: 'LONG' | 'SHORT';
  qty: number;
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  pnlDollars: number;
  pnlPoints: number;
  returnPct: number;
  slTicks?: number | null;
  tpTicks?: number | null;
  tickSize?: number;
  reason: 'SIGNAL' | 'TP' | 'TP1' | 'TP2' | 'SL' | 'TRAIL' | 'BE' | 'MANUAL' | 'EOD';
  netGexAtEntry: number | null;
  netDexAtEntry: number | null;
  deltaAtEntry: number;
  setupTag?: string;
  note?: string;
  maePoints?: number;
  mfePoints?: number;
  commissionPaid?: number;
  slippagePoints?: number;
  entryContext?: TradeSnapshotContext;
  exitContext?: TradeSnapshotContext;
}

export interface BacktestRunResult {
  id: string;
  name: string;
  mode: 'manual' | 'auto_pinescript';
  symbol: string;
  timeframe: OrderflowTimeframe;
  startDate: string;
  endDate: string;
  createdAt: number;
  initialCapital: number;
  finalEquity: number;
  netPnl: number;
  returnPct: number;
  winRatePct: number;
  profitFactor: number;
  maxDrawdownPct: number;
  sharpeRatio: number;
  sortinoRatio: number;
  expectancyDollars: number;
  totalTrades: number;
  avgTradesPerMonth: number;
  avgPnlPerTrade: number;
  avgTradeSize: number;
  avgTpTicks: number | null;
  avgSlTicks: number | null;
  rewardRiskRatio: number | null;
  realizedPayoffRatio: number | null;
  grossProfit: number;
  grossLoss: number;
  avgWin: number;
  avgLoss: number;
  pineCode?: string;
  htfTimeframe?: OrderflowTimeframe | 'none';
  stressConfig?: {
    spreadTicks: number;
    slippageTicks: number;
    commissionPerSide: number;
  };
  trades: BacktestTrade[];
  equityCurve: Array<{ time: number; equity: number; drawdownPct: number }>;
  indicatorSeries?: ChartOverlaySeries[];
  aiReview?: AiRunReview;
}

export interface BacktestChartMarker {
  time: number;
  price: number;
  side: 'BUY' | 'SELL' | 'EXIT';
  label?: string;
  tradeId?: string;
}

export interface MonteCarloResult {
  iterations: number;
  tradesPerPath: number;
  p5Curve: number[];
  p25Curve: number[];
  p50Curve: number[];
  p75Curve: number[];
  p95Curve: number[];
  samplePaths: number[][];
  medianFinalEquity: number;
  p5FinalEquity: number;
  p95FinalEquity: number;
  probProfitPct: number;
  riskOfRuinPct: number;
  medianMaxDrawdownPct: number;
  p95MaxDrawdownPct: number;
  kellyFractionPct: number;
  drawdownHistogram: Array<{ bucket: string; count: number }>;
}

export interface PublicSnapshot {
  generated_at_iso: string;
  server_ts_ms?: number;
  market_open?: boolean;
  active_symbol?: string;
  market_labels?: {
    future: string;
    spot: string;
    etf: string;
    orderflow_available: boolean;
  };
  mode: 'live_public_feeds' | 'local_fastapi';
  spots: {
    NQ: { price: number; bid: number; ask: number; source: string };
    NDX: { price: number; bid: number; ask: number; source: string };
    QQQ: { price: number; bid: number; ask: number; source: string };
    VIX: { price: number; bid: number; ask: number; source: string };
  };
  spots_by_symbol?: Record<string, { price: number; bid: number; ask: number; source: string }>;
  price_trail?: number[];
  basis: {
    ratio: number;
    basis: number;
  };
  rates: {
    rf_1m: number;
    rf_3m: number;
    qqq_div_yield: number;
    source: string;
  };
  volatility: {
    vix: number;
    vxn_proxy: number;
    vxn_near_var: number;
    vxn_next_var: number;
    expected_move: {
      anchor_nq: number;
      em_vol: number;
      em_straddle: number;
      primary_em: number;
      upper_1sd: number;
      lower_1sd: number;
      upper_2sd?: number;
      lower_2sd?: number;
    };
  };
  dealer_exposure: {
    underlying: string;
    expiry_filter?: GexExpiryFilter;
    spot_used: number;
    nq_spot: number;
    net_gex: number;
    net_dex: number;
    call_wall_underlying: number | null;
    put_wall_underlying: number | null;
    gamma_flip_underlying: number | null;
    call_wall_nq: number | null;
    put_wall_nq: number | null;
    gamma_flip_nq: number | null;
    cw_confidence_pct?: number;
    pw_confidence_pct?: number;
    flip_confidence_pct?: number;
    gex_overall_confidence_pct?: number;
  };
  gex_key_levels?: GexKeyLevel[];
  gex_levels_top: GexStrikeRow[];
  gex_surface?: GexSurfacePoint[];
  premarket_static?: PremarketStaticBaseline | null;
  chain_sample: OptionRow[];
  orderflow: {
    mode: string;
    best_bid: number;
    best_ask: number;
    cvd: number;
    dom_top_bids: { price: number; size: number }[];
    dom_top_asks: { price: number; size: number }[];
    imbalances?: Array<{ type: string; price: number; ratio: number }>;
    absorptions?: Array<{ side: string; price: number; exec_vol: number; reloaded_size: number; time?: number }>;
    dom_anomalies?: DomAnomalyAlert[];
    recent_trades: {
      price: number;
      size: number;
      aggressor: 'ASK_BUY' | 'BID_SELL';
      tick_delta: number;
      time: number;
    }[];
  };
  intraday_gex_migration?: IntradayGexMigrationPoint[];
  greeks_profile?: {
    vanna_net: number;
    charm_net: number;
    speed_net: number;
    dealer_hedging_pressure: number;
    dealer_hedging_regime: string;
    zero_dte_gex: number;
    weekly_gex: number;
    monthly_gex: number;
    by_expiry_stack: ExpiryGexStackRow[];
    cross_basis_series: CrossBasisPoint[];
  };
  feed_telemetry?: FeedTelemetryPoint[];
  data_coverage?: DataCoverageMetadata;
  feed_health: Record<
    string,
    {
      status: 'ok' | 'error';
      detail: string;
      records: number;
    }
  >;
}

export interface ResolvedActiveGexView {
  effectiveFeed: 'STATIC_PREMARKET' | 'DELAYED_15M_INTRADAY';
  feedBadge: string;
  reasonSummary: string;
  callWallNq: number | null;
  putWallNq: number | null;
  gammaFlipNq: number | null;
  netGex: number | null;
  netDex: number | null;
  gexKeyLevels: GexKeyLevel[];
  gexLevelsTop: GexStrikeRow[];
  gexSurface: GexSurfacePoint[];
}

export interface ActiveGexFeedInput {
  dealer_exposure?: {
    call_wall_nq: number | null;
    put_wall_nq: number | null;
    gamma_flip_nq: number | null;
    net_gex: number | null;
    net_dex: number | null;
  };
  gex_key_levels?: GexKeyLevel[];
  gex_levels_top?: GexStrikeRow[];
  gex_surface?: GexSurfacePoint[];
  premarket_static?: PremarketStaticBaseline | null;
}

export function resolveActiveGexView(
  snapshot: ActiveGexFeedInput | null | undefined,
  mode: GexFeedMode,
): ResolvedActiveGexView {
  const pm = snapshot?.premarket_static ?? null;
  const delayedCw = snapshot?.dealer_exposure?.call_wall_nq ?? null;
  const delayedPw = snapshot?.dealer_exposure?.put_wall_nq ?? null;
  const delayedFlip = snapshot?.dealer_exposure?.gamma_flip_nq ?? null;
  const delayedNetGex = snapshot?.dealer_exposure?.net_gex ?? null;
  const delayedNetDex = snapshot?.dealer_exposure?.net_dex ?? null;
  const delayedKeys = snapshot?.gex_key_levels || [];
  const delayedRows = snapshot?.gex_levels_top || [];
  const delayedSurface = snapshot?.gex_surface || [];

  if (mode === 'static') {
    return {
      effectiveFeed: 'STATIC_PREMARKET',
      feedBadge: 'DAILY OI STATIC',
      reasonSummary: pm
        ? `Daily Settled OI (${pm.captured_phase === 'PREMARKET_SETTLED' ? 'Overnight OI' : 'Session Anchor'})`
        : 'Waiting for Daily Settled OI baseline',
      callWallNq: pm?.call_wall_nq ?? null,
      putWallNq: pm?.put_wall_nq ?? null,
      gammaFlipNq: pm?.gamma_flip_nq ?? null,
      netGex: pm?.net_gex ?? null,
      netDex: pm?.net_dex ?? null,
      gexKeyLevels: pm?.gex_key_levels ?? [],
      gexLevelsTop: pm?.gex_levels_top ?? [],
      gexSurface: pm?.gex_surface ?? [],
    };
  }

  return {
    effectiveFeed: 'DELAYED_15M_INTRADAY',
    feedBadge: mode === 'both' ? '15M LIVE + DAILY OI' : '15M DELAYED · ~1s',
    reasonSummary:
      mode === 'both'
        ? 'Showing both 15m Delayed Live (~1s) and Daily Settled OI walls'
        : '15m delayed intraday OI + flow updating ~1s',
    callWallNq: delayedCw,
    putWallNq: delayedPw,
    gammaFlipNq: delayedFlip,
    netGex: delayedNetGex,
    netDex: delayedNetDex,
    gexKeyLevels: delayedKeys,
    gexLevelsTop: delayedRows,
    gexSurface: delayedSurface,
  };
}

const SQRT_2PI = Math.sqrt(2 * Math.PI);

function normPdf(x: number): number {
  return Math.exp(-0.5 * x * x) / SQRT_2PI;
}

function normCdf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const absX = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * absX);
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const erf = 1 - (((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t) * Math.exp(-absX * absX);
  return 0.5 * (1 + sign * erf);
}

export function yearsToExpiry(expStr: string, nowMs: number = Date.now()): number {
  const parsed = Date.parse(`${expStr.slice(0, 10)}T20:00:00Z`);
  if (Number.isNaN(parsed)) return 1 / 365;
  const sec = (parsed - nowMs) / 1000;
  return Math.max(sec / (365 * 86400), 1 / (365 * 24));
}

export function computeBsmGreeks(
  spot: number,
  strike: number,
  tau: number,
  iv: number,
  isCall: boolean,
  r: number,
  q: number,
): { delta: number; gamma: number; vega: number; theta: number; vanna: number; charm: number; speed: number } {
  if (spot <= 0 || strike <= 0) {
    return { delta: 0, gamma: 0, vega: 0, theta: 0, vanna: 0, charm: 0, speed: 0 };
  }
  const T = Math.max(tau, 1e-5);
  const sigma = Math.min(Math.max(iv > 0 ? iv : 0.25, 1e-4), 5.0);
  const sqrtT = Math.sqrt(T);
  const sigSqrtT = sigma * sqrtT;

  const d1 = (Math.log(spot / strike) + (r - q + 0.5 * sigma * sigma) * T) / sigSqrtT;
  const d2 = d1 - sigSqrtT;
  const expQT = Math.exp(-q * T);
  const expRT = Math.exp(-r * T);
  const nd1 = normCdf(d1);
  const nd2 = normCdf(d2);
  const npd1 = normPdf(d1);

  const delta = isCall ? expQT * nd1 : expQT * (nd1 - 1);
  const gamma = (expQT * npd1) / (spot * sigSqrtT);
  // Vega per 1% IV move (0.01)
  const vega = (spot * expQT * npd1 * sqrtT) * 0.01;
  // Theta per calendar day
  const term1 = -(spot * expQT * npd1 * sigma) / (2 * sqrtT);
  const annualTheta = isCall
    ? term1 - r * strike * expRT * nd2 + q * spot * expQT * nd1
    : term1 + r * strike * expRT * (1 - nd2) - q * spot * expQT * (1 - nd1);
  const theta = annualTheta / 365;
  const vanna = -expQT * npd1 * (d2 / sigma);
  const commonCharm = (expQT * npd1 * (2 * (r - q) * T - d2 * sigSqrtT)) / (2 * T * sigSqrtT);
  const charm = isCall ? q * expQT * nd1 - commonCharm : q * expQT * (nd1 - 1) - commonCharm;
  // Speed: dGamma / dSpot
  const speed = (-gamma / spot) * (1 + d1 / sigSqrtT);

  return { delta, gamma, vega, theta, vanna, charm, speed };
}

export function solveBsmIv(
  targetMid: number,
  spot: number,
  strike: number,
  tau: number,
  isCall: boolean,
  r: number,
  q: number,
): number {
  if (targetMid <= 0 || spot <= 0 || strike <= 0 || tau <= 0) return 0;
  const T = Math.max(tau, 1e-5);
  const expQT = Math.exp(-q * T);
  const expRT = Math.exp(-r * T);
  const intrinsic = isCall
    ? Math.max(0, spot * expQT - strike * expRT)
    : Math.max(0, strike * expRT - spot * expQT);
  if (targetMid <= intrinsic * 0.98) return 0;

  const bsmPrice = (sigma: number) => {
    const sigSqrtT = sigma * Math.sqrt(T);
    const d1 = (Math.log(spot / strike) + (r - q + 0.5 * sigma * sigma) * T) / sigSqrtT;
    const d2 = d1 - sigSqrtT;
    return isCall
      ? spot * expQT * normCdf(d1) - strike * expRT * normCdf(d2)
      : strike * expRT * normCdf(-d2) - spot * expQT * normCdf(-d1);
  };

  let lo = 0.02;
  let hi = 3.5;
  if (bsmPrice(lo) > targetMid || bsmPrice(hi) < targetMid) return 0;
  for (let i = 0; i < 24; i++) {
    const mid = 0.5 * (lo + hi);
    if (bsmPrice(mid) < targetMid) lo = mid;
    else hi = mid;
  }
  return Number((0.5 * (lo + hi)).toFixed(4));
}

const OCC_RE = /^([A-Z]+?)(\d{6})([CP])(\d{8})$/;

export function parseOccSymbol(occ: string): { expiration: string; right: 'C' | 'P'; strike: number } | null {
  const m = OCC_RE.exec(occ.trim().toUpperCase());
  if (!m) return null;
  const [, , yymmdd, right, strikeRaw] = m;
  const expiration = `20${yymmdd.slice(0, 2)}-${yymmdd.slice(2, 4)}-${yymmdd.slice(4, 6)}`;
  return {
    expiration,
    right: right as 'C' | 'P',
    strike: Number.parseInt(strikeRaw, 10) / 1000,
  };
}

function computeTermVariance(
  calls: Map<number, OptionRow>,
  puts: Map<number, OptionRow>,
  T: number,
  r: number,
): number | null {
  const common = [...calls.keys()].filter((k) => puts.has(k)).sort((a, b) => a - b);
  if (common.length < 5 || T <= 0) return null;

  let bestStrike: number | null = null;
  let bestDiff = Number.POSITIVE_INFINITY;
  let bestCpDiff = 0;

  for (const k of common) {
    const c = calls.get(k)!;
    const p = puts.get(k)!;
    if (c.mid <= 0 || p.mid <= 0) continue;
    const diff = Math.abs(c.mid - p.mid);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestStrike = k;
      bestCpDiff = c.mid - p.mid;
    }
  }

  if (bestStrike === null) return null;
  const expRt = Math.exp(r * T);
  const F = bestStrike + expRt * bestCpDiff;
  const allStrikes = [...new Set([...calls.keys(), ...puts.keys()])].sort((a, b) => a - b);
  const le = allStrikes.filter((k) => k <= F);
  if (!le.length) return null;
  const K0 = le[le.length - 1];

  const selected = new Map<number, number>();
  let zeroStreak = 0;
  for (const k of [...puts.keys()].filter((s) => s < K0).sort((a, b) => b - a)) {
    const opt = puts.get(k)!;
    if (opt.bid <= 0) {
      zeroStreak += 1;
      if (zeroStreak >= 2) break;
      continue;
    }
    zeroStreak = 0;
    if (opt.mid > 0) selected.set(k, opt.mid);
  }

  zeroStreak = 0;
  for (const k of [...calls.keys()].filter((s) => s > K0).sort((a, b) => a - b)) {
    const opt = calls.get(k)!;
    if (opt.bid <= 0) {
      zeroStreak += 1;
      if (zeroStreak >= 2) break;
      continue;
    }
    zeroStreak = 0;
    if (opt.mid > 0) selected.set(k, opt.mid);
  }

  const k0Mids = [calls.get(K0)?.mid ?? 0, puts.get(K0)?.mid ?? 0].filter((m) => m > 0);
  if (k0Mids.length) {
    selected.set(K0, k0Mids.reduce((a, b) => a + b, 0) / k0Mids.length);
  }

  const ordered = [...selected.keys()].sort((a, b) => a - b);
  if (ordered.length < 3) return null;

  let sumContrib = 0;
  for (let i = 0; i < ordered.length; i++) {
    const k = ordered[i];
    const dk =
      i === 0
        ? ordered[1] - ordered[0]
        : i === ordered.length - 1
          ? ordered[ordered.length - 1] - ordered[ordered.length - 2]
          : 0.5 * (ordered[i + 1] - ordered[i - 1]);
    sumContrib += (dk / (k * k)) * expRt * selected.get(k)!;
  }

  const sigmaSq = (2 / T) * sumContrib - (1 / T) * (F / K0 - 1) ** 2;
  return sigmaSq > 0 ? sigmaSq : null;
}

export function computeVxnProxy(
  quotes: OptionRow[],
  r: number,
  nowMs: number = Date.now(),
): { vxn: number; nearVar: number; nextVar: number } {
  const MIN_YEAR = 365 * 1440;
  const MIN_30 = 30 * 1440;
  const byExp = new Map<string, { C: Map<number, OptionRow>; P: Map<number, OptionRow> }>();

  for (const q of quotes) {
    if (!byExp.has(q.expiration)) {
      byExp.set(q.expiration, { C: new Map(), P: new Map() });
    }
    byExp.get(q.expiration)![q.right].set(q.strike, q);
  }

  const terms: { mins: number; exp: string }[] = [];
  for (const exp of byExp.keys()) {
    const parsed = Date.parse(`${exp.slice(0, 10)}T20:00:00Z`);
    if (Number.isNaN(parsed)) continue;
    const mins = (parsed - nowMs) / 60000;
    if (mins > 1440) terms.push({ mins, exp });
  }
  terms.sort((a, b) => a.mins - b.mins);
  const fallbackAtmIv = (): number => {
    const validIvs = quotes
      .filter((q) => q.iv > 0.02 && q.iv < 3.0 && q.open_interest > 0)
      .map((q) => q.iv * 100);
    if (!validIvs.length) return 0;
    validIvs.sort((a, b) => a - b);
    return validIvs[Math.floor(validIvs.length / 2)];
  };

  if (terms.length < 2) return { vxn: fallbackAtmIv(), nearVar: 0, nextVar: 0 };

  let near = terms[0];
  let next = terms[1];
  let foundBracket = false;
  for (let i = 0; i < terms.length - 1; i++) {
    if (terms[i].mins <= MIN_30 && MIN_30 < terms[i + 1].mins) {
      near = terms[i];
      next = terms[i + 1];
      foundBracket = true;
      break;
    }
  }
  if (!foundBracket) {
    const closest = [...terms].sort((a, b) => Math.abs(a.mins - MIN_30) - Math.abs(b.mins - MIN_30)).slice(0, 2);
    closest.sort((a, b) => a.mins - b.mins);
    near = closest[0];
    next = closest[1];
  }

  const T1 = near.mins / MIN_YEAR;
  const T2 = next.mins / MIN_YEAR;
  const v1 = computeTermVariance(byExp.get(near.exp)!.C, byExp.get(near.exp)!.P, T1, r);
  const v2 = computeTermVariance(byExp.get(next.exp)!.C, byExp.get(next.exp)!.P, T2, r);

  if (v1 === null && v2 === null) return { vxn: fallbackAtmIv(), nearVar: 0, nextVar: 0 };
  if (v1 === null && v2 !== null) return { vxn: 100 * Math.sqrt(Math.max(v2, 0)), nearVar: 0, nextVar: v2 };
  if (v2 === null && v1 !== null) return { vxn: 100 * Math.sqrt(Math.max(v1, 0)), nearVar: v1, nextVar: 0 };

  const denom = next.mins - near.mins;
  const var30 =
    Math.abs(denom) < 1e-6
      ? v1!
      : (T1 * v1! * ((next.mins - MIN_30) / denom) + T2 * v2! * ((MIN_30 - near.mins) / denom)) * (MIN_YEAR / MIN_30);

  if (var30 <= 0) return { vxn: fallbackAtmIv(), nearVar: v1!, nextVar: v2! };
  return { vxn: 100 * Math.sqrt(var30), nearVar: v1!, nextVar: v2! };
}

/**
 * Deterministic model & market quote accuracy percentage (0–99.5%) for an individual OptionRow,
 * derived strictly from bid-ask spread tightness, liquidity depth (OI + volume), IV convergence,
 * and moneyness proximity.
 */
export function computeOptionAccuracyPct(row: OptionRow | undefined, underlyingSpot: number): number {
  if (!row) return 0;
  let score = 52;

  // 1. Live NBBO quote tightness (up to +26 pts)
  const mid = row.mid > 0 ? row.mid : row.bid > 0 && row.ask > 0 ? 0.5 * (row.bid + row.ask) : row.last;
  if (row.bid > 0 && row.ask > 0 && row.ask >= row.bid && mid > 0) {
    const spreadRatio = (row.ask - row.bid) / mid;
    if (spreadRatio <= 0.015) score += 26;
    else if (spreadRatio <= 0.04) score += 23;
    else if (spreadRatio <= 0.08) score += 19;
    else if (spreadRatio <= 0.16) score += 13;
    else if (spreadRatio <= 0.35) score += 7;
    else score += 2;
  } else if (mid > 0) {
    score += 8;
  }

  // 2. Open interest & volume backing (up to +14 pts)
  const oiLog = Math.log10(Math.max(row.open_interest, 1) + 1); // 0..4.5
  const volLog = Math.log10(Math.max(row.volume, 1) + 1);
  score += Math.min(10, oiLog * 2.4);
  score += Math.min(4, volLog * 1.15);

  // 3. IV & BSM convergence sanity (up to +5 pts)
  if (row.iv > 0.05 && row.iv < 1.8 && Number.isFinite(row.gamma) && Number.isFinite(row.delta)) {
    score += 5;
  } else if (row.iv > 0.02 && row.iv < 3.0) {
    score += 2;
  }

  // 4. Distance from spot penalty for extreme illiquid tails
  if (underlyingSpot > 0 && row.strike > 0) {
    const dist = Math.abs(row.strike - underlyingSpot) / underlyingSpot;
    if (dist <= 0.03) score += 2.5;
    else if (dist > 0.15) score -= Math.min(18, (dist - 0.15) * 60);
  }

  return Math.round(Math.max(12, Math.min(99.4, score)) * 10) / 10;
}

/**
 * Deterministic accuracy percentage (0–99.4%) for a GEX/DEX strike row,
 * combining exact strike contract quote fidelity when available with OI liquidity & distance-to-spot weighting.
 */
export function computeStrikeLevelAccuracyPct(
  row: GexStrikeRow,
  nqSpot: number,
  matchingContracts: OptionRow[] = [],
  underlyingSpot = 0,
): { pct: number; reason: string } {
  if (matchingContracts.length > 0) {
    const avgContractPct =
      matchingContracts.reduce((acc, c) => acc + computeOptionAccuracyPct(c, underlyingSpot > 0 ? underlyingSpot : row.strike), 0) /
      matchingContracts.length;
    const totalOi = row.call_oi + row.put_oi;
    const oiAdj = totalOi >= 5000 ? 1.0 : totalOi >= 500 ? 0 : -4;
    const pct = Math.round(Math.max(18, Math.min(99.3, avgContractPct + oiAdj)) * 10) / 10;
    return {
      pct,
      reason: `Live quotes (${matchingContracts.length} contracts) · OI ${totalOi.toLocaleString()}`,
    };
  }

  const totalOi = Math.max(0, row.call_oi + row.put_oi);
  const oiScore = Math.min(26, Math.log10(totalOi + 1) * 5.8);
  const distPct = nqSpot > 0 ? Math.abs(row.nq_strike - nqSpot) / nqSpot : 0.05;
  const proxScore = Math.max(0, 18 - distPct * 155);
  const twoSidedBonus = row.call_oi > 0 && row.put_oi > 0 ? 5.5 : 1.5;
  const pct = Math.round(Math.max(22, Math.min(98.5, 48 + oiScore + proxScore + twoSidedBonus)) * 10) / 10;
  return {
    pct,
    reason: `OI ${totalOi.toLocaleString()} · ${(distPct * 100).toFixed(1)}% from spot`,
  };
}

/**
 * Independent accuracy ratings (0–99.4%) for GEX (second-order gamma convexity) and
 * DEX (first-order delta hedge stability) at a single strike level.
 */
export function computeStrikeGexAndDexAccuracyPct(
  row: GexStrikeRow,
  nqSpot: number,
  matchingContracts: OptionRow[] = [],
  underlyingSpot = 0,
): { gexPct: number; gexReason: string; dexPct: number; dexReason: string } {
  const totalOi = Math.max(0, row.call_oi + row.put_oi);
  const distPct = nqSpot > 0 ? Math.abs(row.nq_strike - nqSpot) / nqSpot : 0.05;
  const twoSidedOi = row.call_oi > 0 && row.put_oi > 0;
  const sideBalance = totalOi > 0 ? Math.min(row.call_oi, row.put_oi) / Math.max(row.call_oi, row.put_oi, 1) : 0;

  if (matchingContracts.length > 0) {
    const refSpot = underlyingSpot > 0 ? underlyingSpot : row.strike;
    const baseAvg =
      matchingContracts.reduce((acc, c) => acc + computeOptionAccuracyPct(c, refSpot), 0) / matchingContracts.length;

    const hasCalls = matchingContracts.some((c) => c.right === 'C');
    const hasPuts = matchingContracts.some((c) => c.right === 'P');
    const validGammaCnt = matchingContracts.filter((c) => Number.isFinite(c.gamma) && c.gamma > 0 && c.iv > 0.04).length;
    const avgSpreadRatio =
      matchingContracts.reduce((acc, c) => {
        const mid = c.mid > 0 ? c.mid : 0.5 * (c.bid + c.ask);
        return acc + (c.bid > 0 && c.ask >= c.bid && mid > 0 ? (c.ask - c.bid) / mid : 0.2);
      }, 0) / matchingContracts.length;

    // GEX Accuracy: weights gamma convexity concentration, Call/Put symmetry, IV cleanliness, and ATM pin sensitivity
    const gammaHealthAdj = (validGammaCnt / matchingContracts.length) * 3.5 - 2.0;
    const gammaWingPenalty = distPct > 0.05 ? Math.min(8, (distPct - 0.05) * 90) : 0;
    const gexSpreadBonus = avgSpreadRatio <= 0.03 ? 2.2 : avgSpreadRatio <= 0.08 ? 0.5 : -2.5;
    const gexSymAdj = (hasCalls && hasPuts ? 1.8 : -2.4) + sideBalance * 1.4;
    const gexPct =
      Math.round(Math.max(18, Math.min(99.2, baseAvg + gammaHealthAdj + gexSpreadBonus + gexSymAdj - gammaWingPenalty)) * 10) /
      10;

    // DEX Accuracy: first-order N(d1) delta is more stable across wings than 2nd-order gamma,
    // but ATM (|delta|~0.5) carries slightly higher spot-jitter sensitivity when spread is wide
    const avgAbsDelta =
      matchingContracts.reduce((acc, c) => acc + Math.abs(c.delta || 0), 0) / matchingContracts.length;
    const atmDeltaJitter = Math.max(0, 1 - Math.abs(avgAbsDelta - 0.5) * 2.5);
    const dexStabilityAdj = (1 - atmDeltaJitter) * 2.8 + (avgSpreadRatio <= 0.05 ? 2.0 : -1.8 * avgSpreadRatio * 10);
    const oiAdj = totalOi >= 5000 ? 1.4 : totalOi >= 500 ? 0.2 : -3.5;
    const dexPct =
      Math.round(Math.max(20, Math.min(99.5, baseAvg + dexStabilityAdj + oiAdj + (hasCalls || hasPuts ? 1.0 : -2.0))) * 10) /
      10;

    return {
      gexPct,
      gexReason: `GEX (${matchingContracts.length} contracts) · IV/Γ fit ${Math.round((validGammaCnt / matchingContracts.length) * 100)}% · Spread ${(avgSpreadRatio * 100).toFixed(1)}% · OI ${totalOi.toLocaleString()}`,
      dexPct,
      dexReason: `DEX (${matchingContracts.length} contracts) · Δ Stability · Spread ${(avgSpreadRatio * 100).toFixed(1)}% · OI ${totalOi.toLocaleString()}`,
    };
  }

  const oiScore = Math.min(26, Math.log10(totalOi + 1) * 5.8);
  const proxGex = Math.max(0, 19 - distPct * 175);
  const symGex = twoSidedOi ? 4.5 + sideBalance * 2.5 : 1.0;
  const gexPct = Math.round(Math.max(20, Math.min(98.4, 46 + oiScore + proxGex + symGex)) * 10) / 10;

  // DEX model remains resilient further from ATM (ITM/OTM deltas converge toward ±1/0)
  const proxDex = Math.max(2, 16 - distPct * 110);
  const wingConvergeBonus = distPct > 0.03 ? Math.min(5.5, distPct * 60) : 0;
  const symDex = twoSidedOi ? 3.5 : 1.8;
  const dexPct = Math.round(Math.max(24, Math.min(98.9, 50 + oiScore + proxDex + wingConvergeBonus + symDex)) * 10) / 10;

  return {
    gexPct,
    gexReason: `GEX OI ${totalOi.toLocaleString()} · Call/Put bal ${(sideBalance * 100).toFixed(0)}% · ${(distPct * 100).toFixed(1)}% from spot`,
    dexPct,
    dexReason: `DEX OI ${totalOi.toLocaleString()} · Δ convergence · ${(distPct * 100).toFixed(1)}% from spot`,
  };
}


