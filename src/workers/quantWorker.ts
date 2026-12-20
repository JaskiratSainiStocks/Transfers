export interface MonteCarloBandPoint {
  step: number;
  p5: number;
  p25: number;
  median: number;
  p75: number;
  p95: number;
}

export interface MonteCarloSummary {
  iterations: number;
  tradeCount: number;
  startEquity: number;
  medianFinal: number;
  meanFinal: number;
  p5Final: number;
  p25Final: number;
  p75Final: number;
  p95Final: number;
  maxDrawdownP50: number;
  maxDrawdownP95: number;
  ruinProbPct: number;
  profitProbPct: number;
  bands: MonteCarloBandPoint[];
  histogram: { bucketLabel: string; min: number; max: number; count: number }[];
}

export interface CompositeVpInputCandle {
  ts: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  buy_volume: number;
  sell_volume: number;
}

export interface CompositeVpBin {
  price: number;
  vol: number;
  buyVol: number;
  sellVol: number;
}

export interface CompositeVpResult {
  bins: CompositeVpBin[];
  poc: number;
  vah: number;
  val: number;
  totalVol: number;
}

function fastPrng(seed: number): () => number {
  let s = seed >>> 0 || 1337;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) % 1000000) / 1000000;
  };
}

export function computeMonteCarloSync(
  tradePnls: number[],
  startEquity: number,
  iterations = 10000,
  ruinDrawdownPct = 20,
): MonteCarloSummary {
  const n = tradePnls.length;
  const safeIters = Math.max(100, Math.min(25000, Math.round(iterations)));
  if (n === 0) {
    return {
      iterations: safeIters,
      tradeCount: 0,
      startEquity,
      medianFinal: startEquity,
      meanFinal: startEquity,
      p5Final: startEquity,
      p25Final: startEquity,
      p75Final: startEquity,
      p95Final: startEquity,
      maxDrawdownP50: 0,
      maxDrawdownP95: 0,
      ruinProbPct: 0,
      profitProbPct: 0,
      bands: [{ step: 0, p5: startEquity, p25: startEquity, median: startEquity, p75: startEquity, p95: startEquity }],
      histogram: [],
    };
  }

  const rand = fastPrng(20261215 ^ n ^ Math.round(startEquity));
  const finals = new Float64Array(safeIters);
  const maxDds = new Float64Array(safeIters);

  // Sample up to 40 evenly spaced step checkpoints across the trade sequence for fan bands
  const maxBandCols = 40;
  const bandSteps: number[] = [0];
  if (n <= maxBandCols) {
    for (let s = 1; s <= n; s++) bandSteps.push(s);
  } else {
    for (let k = 1; k <= maxBandCols; k++) {
      bandSteps.push(Math.min(n, Math.round((k / maxBandCols) * n)));
    }
  }
  const colCount = bandSteps.length;
  const stepToCol = new Map<number, number>();
  bandSteps.forEach((st, idx) => stepToCol.set(st, idx));

  const pathSamples: Float64Array[] = Array.from({ length: colCount }, () => new Float64Array(safeIters));
  let ruinCount = 0;
  let profitCount = 0;
  let sumFinal = 0;
  const ruinThreshold = startEquity * (1 - ruinDrawdownPct / 100);

  for (let i = 0; i < safeIters; i++) {
    let eq = startEquity;
    let peak = startEquity;
    let maxDd = 0;
    let ruined = false;
    pathSamples[0][i] = eq;

    for (let t = 1; t <= n; t++) {
      const idx = Math.floor(rand() * n);
      eq += tradePnls[idx];
      if (eq > peak) peak = eq;
      const dd = peak - eq;
      if (dd > maxDd) maxDd = dd;
      if (eq <= ruinThreshold) ruined = true;
      const col = stepToCol.get(t);
      if (col !== undefined) {
        pathSamples[col][i] = eq;
      }
    }

    finals[i] = eq;
    maxDds[i] = maxDd;
    sumFinal += eq;
    if (ruined) ruinCount++;
    if (eq > startEquity) profitCount++;
  }

  finals.sort();
  maxDds.sort();

  const q = (arr: Float64Array, pct: number) => {
    const idx = Math.min(arr.length - 1, Math.max(0, Math.floor((pct / 100) * (arr.length - 1))));
    return Number(arr[idx].toFixed(2));
  };

  const bands: MonteCarloBandPoint[] = bandSteps.map((st, colIdx) => {
    const col = pathSamples[colIdx];
    col.sort();
    return {
      step: st,
      p5: q(col, 5),
      p25: q(col, 25),
      median: q(col, 50),
      p75: q(col, 75),
      p95: q(col, 95),
    };
  });

  // Build 16-bucket histogram of final equity
  const minF = finals[0];
  const maxF = finals[safeIters - 1];
  const bucketCount = 16;
  const span = Math.max(1, maxF - minF);
  const stepWidth = span / bucketCount;
  const histogram: { bucketLabel: string; min: number; max: number; count: number }[] = [];
  for (let b = 0; b < bucketCount; b++) {
    const bMin = minF + b * stepWidth;
    const bMax = b === bucketCount - 1 ? maxF + 0.01 : minF + (b + 1) * stepWidth;
    histogram.push({
      bucketLabel: `$${Math.round(bMin / 1000)}k`,
      min: Number(bMin.toFixed(0)),
      max: Number(bMax.toFixed(0)),
      count: 0,
    });
  }
  for (let i = 0; i < safeIters; i++) {
    const b = Math.min(bucketCount - 1, Math.max(0, Math.floor((finals[i] - minF) / stepWidth)));
    histogram[b].count++;
  }

  return {
    iterations: safeIters,
    tradeCount: n,
    startEquity,
    medianFinal: q(finals, 50),
    meanFinal: Number((sumFinal / safeIters).toFixed(2)),
    p5Final: q(finals, 5),
    p25Final: q(finals, 25),
    p75Final: q(finals, 75),
    p95Final: q(finals, 95),
    maxDrawdownP50: q(maxDds, 50),
    maxDrawdownP95: q(maxDds, 95),
    ruinProbPct: Number(((ruinCount / safeIters) * 100).toFixed(2)),
    profitProbPct: Number(((profitCount / safeIters) * 100).toFixed(2)),
    bands,
    histogram,
  };
}

export function computeCompositeVpWorker(
  candles: CompositeVpInputCandle[],
  tickStep: number,
  vaPct = 0.7,
): CompositeVpResult {
  if (!candles.length || tickStep <= 0) {
    return { bins: [], poc: 0, vah: 0, val: 0, totalVol: 0 };
  }
  const map = new Map<number, { vol: number; buy: number; sell: number }>();
  let totalVol = 0;

  for (const c of candles) {
    const lo = Math.floor(c.low / tickStep) * tickStep;
    const hi = Math.floor(c.high / tickStep) * tickStep;
    const steps = Math.max(1, Math.min(200, Math.round((hi - lo) / tickStep) + 1));
    const perVol = (c.volume || 0) / steps;
    const perBuy = (c.buy_volume || 0) / steps;
    const perSell = (c.sell_volume || 0) / steps;
    for (let s = 0; s < steps; s++) {
      const p = Number((lo + s * tickStep).toFixed(4));
      const prev = map.get(p) || { vol: 0, buy: 0, sell: 0 };
      prev.vol += perVol;
      prev.buy += perBuy;
      prev.sell += perSell;
      map.set(p, prev);
    }
    totalVol += c.volume || 0;
  }

  const bins = Array.from(map.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([price, d]) => ({
      price,
      vol: d.vol,
      buyVol: d.buy,
      sellVol: d.sell,
    }));

  if (!bins.length) return { bins: [], poc: 0, vah: 0, val: 0, totalVol: 0 };

  let pocIdx = 0;
  for (let i = 1; i < bins.length; i++) {
    if (bins[i].vol > bins[pocIdx].vol) pocIdx = i;
  }

  const target = totalVol * Math.max(0.5, Math.min(0.95, vaPct));
  let acc = bins[pocIdx].vol;
  let loIdx = pocIdx;
  let hiIdx = pocIdx;

  while (acc < target && (loIdx > 0 || hiIdx < bins.length - 1)) {
    const downVol = loIdx > 0 ? bins[loIdx - 1].vol : -1;
    const upVol = hiIdx < bins.length - 1 ? bins[hiIdx + 1].vol : -1;
    if (upVol >= downVol && hiIdx < bins.length - 1) {
      hiIdx++;
      acc += bins[hiIdx].vol;
    } else if (loIdx > 0) {
      loIdx--;
      acc += bins[loIdx].vol;
    } else {
      break;
    }
  }

  return {
    bins,
    poc: bins[pocIdx].price,
    vah: bins[hiIdx].price,
    val: bins[loIdx].price,
    totalVol,
  };
}

// WebWorker message handler
if (typeof self !== 'undefined' && typeof (self as unknown as { document?: unknown }).document === 'undefined') {
  self.onmessage = (e: MessageEvent) => {
    const msg = e.data;
    if (!msg || !msg.id) return;
    try {
      if (msg.type === 'monte_carlo') {
        const result = computeMonteCarloSync(
          msg.tradePnls || [],
          Number(msg.startEquity || 50000),
          Number(msg.iterations || 10000),
          Number(msg.ruinDrawdownPct || 20),
        );
        self.postMessage({ id: msg.id, ok: true, result });
      } else if (msg.type === 'composite_vp') {
        const result = computeCompositeVpWorker(
          msg.candles || [],
          Number(msg.tickStep || 1),
          Number(msg.vaPct || 0.7),
        );
        self.postMessage({ id: msg.id, ok: true, result });
      }
    } catch (err) {
      self.postMessage({
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}
