export type ButterflyCloudId = '15m_gex' | '15m_dex' | 'daily_gex' | 'daily_dex';
export type ButterflyCloudSlot = ButterflyCloudId | 'none';
export type ButterflyCloudPair = [ButterflyCloudSlot, ButterflyCloudSlot];

export interface ButterflyCloudOption {
  id: ButterflyCloudId;
  label: string;
  shortLabel: string;
  feed: '15m' | 'daily';
  metric: 'gex' | 'dex';
  description: string;
}

export const BUTTERFLY_CLOUD_OPTIONS: ButterflyCloudOption[] = [
  {
    id: '15m_gex',
    label: '15m GEX',
    shortLabel: '15m GEX',
    feed: '15m',
    metric: 'gex',
    description: '15-min delayed gamma exposure (Put | Call | Net)',
  },
  {
    id: '15m_dex',
    label: '15m DEX',
    shortLabel: '15m DEX',
    feed: '15m',
    metric: 'dex',
    description: '15-min delayed delta exposure (-Δ | +Δ | Net)',
  },
  {
    id: 'daily_gex',
    label: 'Daily GEX',
    shortLabel: 'Daily GEX',
    feed: 'daily',
    metric: 'gex',
    description: 'Static OI daily gamma exposure (Put | Call | Net)',
  },
  {
    id: 'daily_dex',
    label: 'Daily DEX',
    shortLabel: 'Daily DEX',
    feed: 'daily',
    metric: 'dex',
    description: 'Static OI daily delta exposure (-Δ | +Δ | Net)',
  },
];

export const BUTTERFLY_STORAGE_KEY = 'deepgex_butterfly_pair_v1';
export const DEFAULT_BUTTERFLY_PAIR: ButterflyCloudPair = ['15m_gex', '15m_dex'];

export function isButterflyCloudId(val: unknown): val is ButterflyCloudId {
  return val === '15m_gex' || val === '15m_dex' || val === 'daily_gex' || val === 'daily_dex';
}

export function isButterflyCloudSlot(val: unknown): val is ButterflyCloudSlot {
  return val === 'none' || isButterflyCloudId(val);
}

export function sanitizeButterflyPair(val: unknown): ButterflyCloudPair | null {
  if (!Array.isArray(val) || val.length !== 2) return null;
  const a = val[0];
  const b = val[1];
  if (!isButterflyCloudSlot(a) || !isButterflyCloudSlot(b)) return null;
  if (a !== 'none' && a === b) return null;
  return [a, b];
}

export function getActiveCloudIds(pair: ButterflyCloudPair | null): ButterflyCloudId[] {
  if (!pair) return [];
  const out: ButterflyCloudId[] = [];
  if (pair[0] !== 'none') out.push(pair[0]);
  if (pair[1] !== 'none' && pair[1] !== pair[0]) out.push(pair[1]);
  return out;
}

export function readLocalButterflyPair(): ButterflyCloudPair | null {
  try {
    const raw = localStorage.getItem(BUTTERFLY_STORAGE_KEY);
    if (!raw) return null;
    return sanitizeButterflyPair(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function writeLocalButterflyPair(pair: ButterflyCloudPair): void {
  try {
    localStorage.setItem(BUTTERFLY_STORAGE_KEY, JSON.stringify(pair));
  } catch {
    // ignore storage quota errors
  }
}

export function readSavedButterflyPair(cloudPrefs?: Record<string, unknown>): ButterflyCloudPair | null {
  return sanitizeButterflyPair(cloudPrefs?.butterflyClouds) || readLocalButterflyPair();
}

export function readActiveButterflyPair(cloudPrefs?: Record<string, unknown>): ButterflyCloudPair {
  return readSavedButterflyPair(cloudPrefs) || DEFAULT_BUTTERFLY_PAIR;
}

export function getButterflyCloudMeta(id: ButterflyCloudId): ButterflyCloudOption {
  return BUTTERFLY_CLOUD_OPTIONS.find((opt) => opt.id === id) || BUTTERFLY_CLOUD_OPTIONS[0];
}
