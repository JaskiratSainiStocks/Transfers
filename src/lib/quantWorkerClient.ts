import {
  computeMonteCarloSync,
  type MonteCarloSummary,
  type CompositeVpInputCandle,
  type CompositeVpResult,
  computeCompositeVpWorker,
} from '../workers/quantWorker';

let workerInstance: Worker | null = null;
let reqSeq = 1;
const pending = new Map<
  number,
  { resolve: (val: unknown) => void; reject: (err: Error) => void }
>();

function getWorker(): Worker | null {
  if (typeof window === 'undefined' || typeof Worker === 'undefined') return null;
  if (!workerInstance) {
    try {
      workerInstance = new Worker(
        new URL('../workers/quantWorker.ts', import.meta.url),
        { type: 'module' },
      );
      workerInstance.onmessage = (e: MessageEvent) => {
        const msg = e.data;
        if (!msg || !msg.id) return;
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        if (msg.ok) entry.resolve(msg.result);
        else entry.reject(new Error(msg.error || 'Worker calculation failed'));
      };
      workerInstance.onerror = () => {
        // Fallback gracefully if worker fails to load
        for (const [id, entry] of pending.entries()) {
          pending.delete(id);
          entry.reject(new Error('Worker runtime error'));
        }
        workerInstance = null;
      };
    } catch {
      return null;
    }
  }
  return workerInstance;
}

export async function runMonteCarloAsync(
  tradePnls: number[],
  startEquity: number,
  iterations = 10000,
  ruinDrawdownPct = 20,
): Promise<MonteCarloSummary> {
  const w = getWorker();
  if (!w) {
    return computeMonteCarloSync(tradePnls, startEquity, iterations, ruinDrawdownPct);
  }
  const id = reqSeq++;
  try {
    return await new Promise<MonteCarloSummary>((resolve, reject) => {
      pending.set(id, {
        resolve: (v) => resolve(v as MonteCarloSummary),
        reject,
      });
      w.postMessage({
        id,
        type: 'monte_carlo',
        tradePnls,
        startEquity,
        iterations,
        ruinDrawdownPct,
      });
    });
  } catch {
    return computeMonteCarloSync(tradePnls, startEquity, iterations, ruinDrawdownPct);
  }
}

export async function runCompositeVpAsync(
  candles: CompositeVpInputCandle[],
  tickStep: number,
  vaPct = 0.7,
): Promise<CompositeVpResult> {
  const w = getWorker();
  if (!w) {
    return computeCompositeVpWorker(candles, tickStep, vaPct);
  }
  const id = reqSeq++;
  try {
    return await new Promise<CompositeVpResult>((resolve, reject) => {
      pending.set(id, {
        resolve: (v) => resolve(v as CompositeVpResult),
        reject,
      });
      w.postMessage({
        id,
        type: 'composite_vp',
        candles,
        tickStep,
        vaPct,
      });
    });
  } catch {
    return computeCompositeVpWorker(candles, tickStep, vaPct);
  }
}

export type { MonteCarloSummary, CompositeVpResult };
