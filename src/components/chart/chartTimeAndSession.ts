import type { ChartTimezone, OrderflowTimeframe } from '../../lib/quantMath';

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAY_TO_NUM: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const ET_DT_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

const LOC_DT_FORMATTER = new Intl.DateTimeFormat('en-US', {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

export interface ZoneDateParts {
  year: number;
  monthIdx: number; // 0-11
  monthShort: string;
  day: number;
  weekday: number; // 0=Sun..6=Sat
  hour: number;
  minute: number;
  second: number;
  hh: string;
  mm: string;
  ss: string;
  minutesFromMidnight: number;
}

export function getEtParts(ts: number): ZoneDateParts {
  return getZoneParts(ts, 'ET');
}

const ZONE_MINUTE_CACHE = new Map<string, Omit<ZoneDateParts, 'second' | 'ss'>>();
const SESSION_DAY_CACHE = new Map<number, string>();

export function getZoneParts(ts: number, tz: ChartTimezone = 'ET'): ZoneDateParts {
  const safeTs = Number.isFinite(ts) ? ts : Date.now();
  const second = Math.floor((((safeTs % 60_000) + 60_000) % 60_000) / 1000);
  const ss = second < 10 ? `0${second}` : String(second);
  if (tz === 'UTC') {
    const d = new Date(safeTs);
    const year = d.getUTCFullYear();
    const monthIdx = d.getUTCMonth();
    const day = d.getUTCDate();
    const weekday = d.getUTCDay();
    const hour = d.getUTCHours();
    const minute = d.getUTCMinutes();
    return {
      year,
      monthIdx,
      monthShort: MONTH_NAMES[monthIdx] || 'Jan',
      day,
      weekday,
      hour,
      minute,
      second,
      hh: String(hour).padStart(2, '0'),
      mm: String(minute).padStart(2, '0'),
      ss,
      minutesFromMidnight: hour * 60 + minute,
    };
  }
  const minKey = `${tz}:${Math.floor(safeTs / 60_000)}`;
  const cached = ZONE_MINUTE_CACHE.get(minKey);
  if (cached) {
    return { ...cached, second, ss };
  }
  const fmt = tz === 'LOC' ? LOC_DT_FORMATTER : ET_DT_FORMATTER;
  const parts = fmt.formatToParts(new Date(safeTs));
  const map: Record<string, string> = {};
  for (const p of parts) map[p.type] = p.value;
  const year = Number(map.year || new Date(safeTs).getUTCFullYear());
  const monthIdx = Math.max(0, Math.min(11, Number(map.month || '1') - 1));
  const day = Number(map.day || '1');
  const weekday = WEEKDAY_TO_NUM[map.weekday || ''] ?? new Date(safeTs).getUTCDay();
  const hour = Number(map.hour === '24' ? '0' : map.hour || '0');
  const minute = Number(map.minute || '0');
  const baseParts: Omit<ZoneDateParts, 'second' | 'ss'> = {
    year,
    monthIdx,
    monthShort: MONTH_NAMES[monthIdx] || 'Jan',
    day,
    weekday,
    hour,
    minute,
    hh: String(hour).padStart(2, '0'),
    mm: String(minute).padStart(2, '0'),
    minutesFromMidnight: hour * 60 + minute,
  };
  if (ZONE_MINUTE_CACHE.size > 4096) ZONE_MINUTE_CACHE.clear();
  ZONE_MINUTE_CACHE.set(minKey, baseParts);
  return { ...baseParts, second, ss };
}

export function getTimezoneSuffix(tz: ChartTimezone): string {
  if (tz === 'UTC') return 'UTC';
  if (tz === 'LOC') return 'LOC';
  return 'ET';
}

export function formatChartCandleTime(
  ts: number,
  tf: OrderflowTimeframe,
  tz: ChartTimezone = 'ET',
  includeDate = false,
): string {
  const p = getZoneParts(ts, tz);
  if (tf === '1M') {
    return `${p.year}-${String(p.monthIdx + 1).padStart(2, '0')}`;
  }
  const yy = String(p.year).slice(-2);
  const mo = String(p.monthIdx + 1).padStart(2, '0');
  const da = String(p.day).padStart(2, '0');
  if (tf === '1d' || tf === '1w') {
    return `${yy}/${mo}/${da}`;
  }
  const hhmm = `${p.hh}:${p.mm}`;
  const sec = `${p.hh}:${p.mm}:${p.ss}`;
  const isSubMin = tf === '1s' || tf === '5s' || tf === '15s' || tf === '30s';
  if (includeDate) {
    return `${mo}/${da} ${isSubMin ? sec : hhmm}`;
  }
  return isSubMin ? sec : hhmm;
}

export function formatZoneStamp(ts: number, tz: ChartTimezone = 'ET'): string {
  const p = getZoneParts(ts, tz);
  return `${p.monthShort} ${p.day} ${p.hh}:${p.mm} ${getTimezoneSuffix(tz)}`;
}

export function formatZoneWindow(
  startMs: number,
  endMs: number,
  tz: ChartTimezone = 'ET',
  compact = false,
): string {
  const s = getZoneParts(startMs, tz);
  const e = getZoneParts(endMs, tz);
  const sfx = getTimezoneSuffix(tz);
  if (!compact) {
    return `${s.monthShort} ${s.day} ${s.hh}:${s.mm} - ${e.monthShort} ${e.day} ${e.hh}:${e.mm} ${sfx}`;
  }
  return `${s.monthShort} ${s.day} ${s.hh}:${s.mm}-${e.hh}:${e.mm} ${sfx}`;
}

export function formatClock(ts: number, tz: ChartTimezone = 'ET'): string {
  const p = getZoneParts(ts, tz);
  return `${p.hh}:${p.mm}:${p.ss} ${getTimezoneSuffix(tz)}`;
}

export function formatDateTimeLocalValue(ts: number, tz: ChartTimezone = 'ET'): string {
  const p = getZoneParts(ts, tz);
  const mo = String(p.monthIdx + 1).padStart(2, '0');
  const da = String(p.day).padStart(2, '0');
  return `${p.year}-${mo}-${da}T${p.hh}:${p.mm}`;
}

/**
 * Resolves exact ET timezone offset in milliseconds for a given timestamp (handles EST vs EDT).
 */
export function getEtUtcOffsetMs(ts: number): number {
  const p = getZoneParts(ts, 'ET');
  const asUtc = Date.UTC(p.year, p.monthIdx, p.day, p.hour, p.minute, p.second);
  const flooredSec = Math.floor(ts / 1000) * 1000;
  return asUtc - flooredSec;
}

/**
 * Converts an ET wall-clock date/time into exact UTC epoch milliseconds.
 */
export function etWallTimeToUtcMs(
  year: number,
  monthIdx: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
): number {
  const approx = Date.UTC(year, monthIdx, day, hour, minute, second);
  const off1 = getEtUtcOffsetMs(approx);
  const guess = approx - off1;
  const off2 = getEtUtcOffsetMs(guess);
  return approx - off2;
}

/**
 * Returns YYYY-MM-DD of the CME Futures Trading Day (18:00 ET rollover, skipping Saturday/Sunday).
 */
export function getFuturesSessionDayKey(ts: number): string {
  const safeTs = Number.isFinite(ts) ? ts : Date.now();
  const bucket5m = Math.floor(safeTs / 300_000);
  const cached = SESSION_DAY_CACHE.get(bucket5m);
  if (cached) return cached;

  const p = getZoneParts(safeTs, 'ET');
  let addDays = 0;
  // Friday >= 18:00 ET or Saturday -> rolls to Monday session
  if (p.weekday === 5 && p.hour >= 18) addDays = 3;
  else if (p.weekday === 6) addDays = 2;
  else if (p.weekday === 0 && p.hour >= 18) addDays = 1;
  else if (p.hour >= 18) addDays = 1;

  const target = new Date(Date.UTC(p.year, p.monthIdx, p.day + addDays));
  const y = target.getUTCFullYear();
  const m = String(target.getUTCMonth() + 1).padStart(2, '0');
  const d = String(target.getUTCDate()).padStart(2, '0');
  const key = `${y}-${m}-${d}`;
  if (SESSION_DAY_CACHE.size > 4096) SESSION_DAY_CACHE.clear();
  SESSION_DAY_CACHE.set(bucket5m, key);
  return key;
}

export function parseSessionDayKeyDate(dayKey: string): { year: number; monthIdx: number; day: number } {
  const [y, m, d] = dayKey.split('-').map(Number);
  return {
    year: y || 2026,
    monthIdx: Math.max(0, (m || 1) - 1),
    day: d || 1,
  };
}

/**
 * Computes exact RTH & Globex session bounds in UTC ms for the active/upcoming ET trading session.
 * Cleanly advances past post-16:00 ET close and weekend closures (Fri evening / Sat / Sun).
 */
export function getEtSessionBoundsMs(ts: number): {
  rthOpenMs: number;
  firstHourEndMs: number;
  powerHourStartMs: number;
  rthCloseMs: number;
} {
  const et = getZoneParts(ts, 'ET');
  const rthCloseMin = 16 * 60;
  let dayShift = 0;

  if (et.weekday === 6) {
    dayShift = 2; // Saturday -> Monday
  } else if (et.weekday === 0) {
    dayShift = 1; // Sunday -> Monday
  } else if (et.weekday === 5 && et.minutesFromMidnight >= rthCloseMin) {
    dayShift = 3; // Friday >= 16:00 ET -> Monday
  } else if (et.minutesFromMidnight >= rthCloseMin) {
    dayShift = 1; // Weekday >= 16:00 ET -> Next day
  }

  const shifted = new Date(Date.UTC(et.year, et.monthIdx, et.day + dayShift));
  const y = shifted.getUTCFullYear();
  const m = shifted.getUTCMonth();
  const d = shifted.getUTCDate();

  return {
    rthOpenMs: etWallTimeToUtcMs(y, m, d, 9, 30, 0),
    firstHourEndMs: etWallTimeToUtcMs(y, m, d, 10, 30, 0),
    powerHourStartMs: etWallTimeToUtcMs(y, m, d, 14, 30, 0),
    rthCloseMs: etWallTimeToUtcMs(y, m, d, 16, 0, 0),
  };
}

export function getIndicatorAnchorKey(
  ts: number,
  anchor: 'hourly' | 'session' | 'daily' | 'weekly' | 'monthly',
): string {
  const p = getZoneParts(ts, 'ET');
  if (anchor === 'hourly') {
    return `H:${p.year}-${p.monthIdx}-${p.day}-${p.hour}`;
  }
  if (anchor === 'monthly') {
    const sessKey = getFuturesSessionDayKey(ts);
    return `M:${sessKey.slice(0, 7)}`;
  }
  if (anchor === 'weekly') {
    const sessKey = getFuturesSessionDayKey(ts);
    const { year, monthIdx, day } = parseSessionDayKeyDate(sessKey);
    const sessDate = new Date(Date.UTC(year, monthIdx, day));
    const shift = (sessDate.getUTCDay() + 6) % 7;
    const mon = new Date(Date.UTC(year, monthIdx, day - shift));
    return `W:${mon.toISOString().slice(0, 10)}`;
  }
  if (anchor === 'session') {
    const sessDay = getFuturesSessionDayKey(ts);
    const sub = p.minutesFromMidnight >= 9 * 60 + 30 && p.minutesFromMidnight < 18 * 60 ? 'RTH' : 'ETH';
    return `S:${sessDay}:${sub}`;
  }
  return `D:${getFuturesSessionDayKey(ts)}`;
}

export function getTimeframeDurationSec(tf: OrderflowTimeframe): number {
  switch (tf) {
    case '1s':
      return 1;
    case '5s':
      return 5;
    case '15s':
      return 15;
    case '30s':
      return 30;
    case '1m':
      return 60;
    case '5m':
      return 300;
    case '15m':
      return 900;
    case '30m':
      return 1800;
    case '1h':
      return 3600;
    case '4h':
      return 14400;
    case '1d':
      return 86400;
    case '1w':
      return 604800;
    case '1M':
      return 2592000;
  }
}

export function timeframeDurationMs(tf: OrderflowTimeframe): number {
  return getTimeframeDurationSec(tf) * 1000;
}
