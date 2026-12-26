export type ButterflyCloudId =
  | '15m_gex'
  | '15m_dex'
  | 'daily_gex'
  | 'daily_dex'
  | 'volume_delta';
export type ButterflyCloudSlot = ButterflyCloudId | 'none';
export type ButterflyCloudPair = [ButterflyCloudSlot, ButterflyCloudSlot, ButterflyCloudSlot];

export type VpButterflyUnit =
  | 'current_day'
  | 'previous_day'
  | 'monthly'
  | 'weekly'
  | 'daily'
  | 'hourly';

export interface VpButterflyTimeframe {
  unit: VpButterflyUnit;
  value: number;
}

export type VpButterflyTfTuple = [
  VpButterflyTimeframe | null,
  VpButterflyTimeframe | null,
  VpButterflyTimeframe | null,
];

export interface VpDurationOption {
  value: number;
  label: string;
  shortLabel: string;
}

export const VP_UNIT_OPTIONS: Array<{ id: VpButterflyUnit; label: string }> = [
  { id: 'current_day', label: 'Current Day' },
  { id: 'previous_day', label: 'Previous Day' },
  { id: 'monthly', label: 'Monthly' },
  { id: 'weekly', label: 'Weekly' },
  { id: 'daily', label: 'Daily' },
  { id: 'hourly', label: 'Hourly' },
];

export const VP_DURATION_OPTIONS: Record<VpButterflyUnit, VpDurationOption[]> = {
  current_day: [{ value: 1, label: 'Current Day', shortLabel: 'Today' }],
  previous_day: [{ value: 1, label: 'Previous Day', shortLabel: 'Prev Day' }],
  monthly: [
    { value: 12, label: '12 month', shortLabel: '12M' },
    { value: 6, label: '6 month', shortLabel: '6M' },
    { value: 3, label: '3 month', shortLabel: '3M' },
    { value: 1, label: '1 month', shortLabel: '1M' },
  ],
  weekly: [
    { value: 4, label: '4 week', shortLabel: '4W' },
    { value: 3, label: '3 weeks', shortLabel: '3W' },
    { value: 2, label: '2 week', shortLabel: '2W' },
    { value: 1, label: '1 week', shortLabel: '1W' },
  ],
  daily: [
    { value: 6, label: '6 days', shortLabel: '6D' },
    { value: 5, label: '5 days', shortLabel: '5D' },
    { value: 4, label: '4 days', shortLabel: '4D' },
    { value: 3, label: '3 days', shortLabel: '3D' },
    { value: 2, label: '2 days', shortLabel: '2D' },
    { value: 1, label: '1 day', shortLabel: '1D' },
  ],
  hourly: [
    { value: 18, label: '18 hour', shortLabel: '18H' },
    { value: 12, label: '12 hour', shortLabel: '12H' },
    { value: 6, label: '6 hour', shortLabel: '6H' },
    { value: 3, label: '3 hour', shortLabel: '3H' },
    { value: 2, label: '2 hour', shortLabel: '2H' },
    { value: 1, label: '1 hour', shortLabel: '1H' },
  ],
};

export function vpTimeframeToMs(tf: VpButterflyTimeframe): number {
  const HOUR = 3_600_000;
  const DAY = 86_400_000;
  switch (tf.unit) {
    case 'current_day':
    case 'previous_day':
      return DAY;
    case 'hourly':
      return tf.value * HOUR;
    case 'daily':
      return tf.value * DAY;
    case 'weekly':
      return tf.value * 7 * DAY;
    case 'monthly':
      return tf.value * 30 * DAY;
  }
}

export function formatVpButterflyTf(tf: VpButterflyTimeframe | null): string {
  if (!tf) return 'Pick TF';
  if (tf.unit === 'current_day') return 'Today';
  if (tf.unit === 'previous_day') return 'Prev Day';
  const match = VP_DURATION_OPTIONS[tf.unit]?.find((o) => o.value === tf.value);
  if (match) return match.shortLabel;
  const suffix = tf.unit === 'monthly' ? 'M' : tf.unit === 'weekly' ? 'W' : tf.unit === 'daily' ? 'D' : 'H';
  return `${tf.value}${suffix}`;
}

export interface ButterflyCloudOption {
  id: ButterflyCloudId;
  label: string;
  shortLabel: string;
  feed: '15m' | 'daily' | 'volume_delta';
  metric: 'gex' | 'dex' | 'vp_delta';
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
  {
    id: 'volume_delta',
    label: 'Volume / Delta',
    shortLabel: 'VP/Δ',
    feed: 'volume_delta',
    metric: 'vp_delta',
    description: 'Delta (left) & Volume (right) profile butterfly cloud',
  },
];

export const BUTTERFLY_STORAGE_KEY = 'deepgex_butterfly_pair_v1';
export const VP_BUTTERFLY_TF_STORAGE_KEY = 'deepgex_vp_butterfly_tf_v1';
export const DEFAULT_BUTTERFLY_PAIR: ButterflyCloudPair = ['15m_gex', '15m_dex', 'volume_delta'];

export function isButterflyCloudId(val: unknown): val is ButterflyCloudId {
  return (
    val === '15m_gex' ||
    val === '15m_dex' ||
    val === 'daily_gex' ||
    val === 'daily_dex' ||
    val === 'volume_delta'
  );
}

export function isButterflyCloudSlot(val: unknown): val is ButterflyCloudSlot {
  return val === 'none' || isButterflyCloudId(val);
}

export function isVpButterflyUnit(val: unknown): val is VpButterflyUnit {
  return (
    val === 'current_day' ||
    val === 'previous_day' ||
    val === 'monthly' ||
    val === 'weekly' ||
    val === 'daily' ||
    val === 'hourly'
  );
}

export function sanitizeVpButterflyTf(val: unknown): VpButterflyTimeframe | null {
  if (!val || typeof val !== 'object') return null;
  const obj = val as Record<string, unknown>;
  if (!isVpButterflyUnit(obj.unit)) return null;
  if (typeof obj.value !== 'number' || !Number.isFinite(obj.value) || obj.value <= 0) return null;
  const allowed = VP_DURATION_OPTIONS[obj.unit].some((o) => o.value === obj.value);
  if (!allowed) return null;
  return { unit: obj.unit, value: obj.value };
}

export function sanitizeVpButterflyTfTuple(val: unknown): VpButterflyTfTuple {
  if (!Array.isArray(val)) return [null, null, null];
  return [
    sanitizeVpButterflyTf(val[0]),
    sanitizeVpButterflyTf(val[1]),
    sanitizeVpButterflyTf(val[2]),
  ];
}

export function readLocalVpButterflyTfs(): VpButterflyTfTuple {
  try {
    const raw = localStorage.getItem(VP_BUTTERFLY_TF_STORAGE_KEY);
    if (!raw) return [null, null, null];
    return sanitizeVpButterflyTfTuple(JSON.parse(raw));
  } catch {
    return [null, null, null];
  }
}

export function writeLocalVpButterflyTfs(tfs: VpButterflyTfTuple): void {
  try {
    localStorage.setItem(VP_BUTTERFLY_TF_STORAGE_KEY, JSON.stringify(tfs));
  } catch {
    // ignore storage quota errors
  }
}

export function sanitizeButterflyPair(val: unknown): ButterflyCloudPair | null {
  if (!Array.isArray(val) || (val.length !== 2 && val.length !== 3)) return null;
  const a = val[0];
  const b = val[1];
  const c: unknown = val.length === 3 ? val[2] : 'none';
  if (!isButterflyCloudSlot(a) || !isButterflyCloudSlot(b) || !isButterflyCloudSlot(c)) return null;
  const greekSeen = new Set<string>();
  for (const s of [a, b, c]) {
    if (s !== 'none' && s !== 'volume_delta') {
      if (greekSeen.has(s)) return null;
      greekSeen.add(s);
    }
  }
  return [a, b, c];
}

export function getActiveCloudIds(pair: ButterflyCloudPair | null): ButterflyCloudId[] {
  if (!pair) return [];
  const out: ButterflyCloudId[] = [];
  for (const slot of pair) {
    if (slot !== 'none') out.push(slot);
  }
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
