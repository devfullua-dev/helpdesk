import { DateTime, IANAZone } from 'luxon';

/**
 * Working-time calendar of a team.
 *
 * All arithmetic is done on UTC epoch milliseconds; the calendar only decides *which* instants are
 * working time. Working ranges are wall-clock times in the team's IANA time zone, so a 09:00–18:00
 * day is 9 real hours on every date, and a 00:00–24:00 day is 23 h / 25 h on DST transition days.
 */

/** Wall-clock range within one local day, `HH:mm`; `end` may be `24:00`. */
export interface TimeRange {
  start: string;
  end: string;
}

export interface TeamCalendar {
  /** IANA zone, e.g. `Europe/Kyiv`. */
  timezone: string;
  /** Seven entries, index 0 = Monday … 6 = Sunday (ISO weekday − 1). Ranges sorted, non-overlapping. */
  weekly: TimeRange[][];
  /** Local dates `YYYY-MM-DD` with no working time. */
  holidays: string[];
  /**
   * Length of one "working day" for targets like "3 working days". Defaults to the most common
   * non-zero daily total of the weekly schedule (09:00–18:00 → 540).
   */
  dayLengthMinutes?: number;
}

/** Half-open interval `[start, end)` in epoch ms; `end` may be `Infinity`. */
export interface Interval {
  start: number;
  end: number;
}

const MINUTE = 60_000;
/** Safety net against calendars with no working time at all (or every day a holiday). */
const MAX_DAYS_SCANNED = 3_700;

export function parseHm(value: string): number {
  const m = /^([01]\d|2[0-4]):([0-5]\d)$/.exec(value);
  if (!m) throw new Error(`Invalid time "${value}", expected HH:mm`);
  const minutes = Number(m[1]) * 60 + Number(m[2]);
  if (minutes > 24 * 60) throw new Error(`Invalid time "${value}"`);
  return minutes;
}

export function isValidTimeZone(zone: string): boolean {
  return IANAZone.isValidZone(zone);
}

/** Minutes of working time in an ordinary (non-holiday) day for each ISO weekday. */
export function dailyMinutes(cal: TeamCalendar): number[] {
  return cal.weekly.map((ranges) => ranges.reduce((sum, r) => sum + parseHm(r.end) - parseHm(r.start), 0));
}

export function dayLengthMs(cal: TeamCalendar): number {
  if (cal.dayLengthMinutes && cal.dayLengthMinutes > 0) return cal.dayLengthMinutes * MINUTE;
  const counts = new Map<number, number>();
  for (const m of dailyMinutes(cal)) if (m > 0) counts.set(m, (counts.get(m) ?? 0) + 1);
  let best = 0;
  let bestCount = 0;
  for (const [m, c] of counts) {
    if (c > bestCount || (c === bestCount && m > best)) {
      best = m;
      bestCount = c;
    }
  }
  if (best === 0) throw new Error('Calendar has no working time');
  return best * MINUTE;
}

/** Wall-clock `minutes` after local midnight of `day`, resolved in its zone (DST gaps move forward). */
function atLocalMinutes(day: DateTime, minutes: number): number {
  if (minutes === 24 * 60) return day.plus({ days: 1 }).startOf('day').toMillis();
  return DateTime.fromObject(
    { year: day.year, month: day.month, day: day.day, hour: Math.floor(minutes / 60), minute: minutes % 60 },
    { zone: day.zone },
  ).toMillis();
}

/**
 * Working intervals of the calendar, in order, starting at `fromMs` (the first one is clipped).
 * Infinite generator — consumers stop when they have what they need.
 */
export function* workingIntervals(cal: TeamCalendar, fromMs: number): Generator<Interval> {
  if (!isValidTimeZone(cal.timezone)) throw new Error(`Unknown time zone ${cal.timezone}`);
  const holidays = new Set(cal.holidays);
  const parsed = cal.weekly.map((ranges) => ranges.map((r) => [parseHm(r.start), parseHm(r.end)] as const));
  let day = DateTime.fromMillis(fromMs, { zone: cal.timezone }).startOf('day');
  let emptyDays = 0;
  for (;;) {
    let yielded = false;
    if (!holidays.has(day.toISODate() ?? '')) {
      for (const [s, e] of parsed[day.weekday - 1] ?? []) {
        const start = Math.max(atLocalMinutes(day, s), fromMs);
        const end = atLocalMinutes(day, e);
        if (end > start) {
          yielded = true;
          yield { start, end };
        }
      }
    }
    emptyDays = yielded ? 0 : emptyDays + 1;
    if (emptyDays > MAX_DAYS_SCANNED) throw new Error('Calendar has no working time ahead');
    day = day.plus({ days: 1 }).startOf('day');
  }
}

/** Round-the-clock time (urgent tickets): a single endless interval. */
export function* continuousIntervals(fromMs: number): Generator<Interval> {
  yield { start: fromMs, end: Infinity };
}

/**
 * Removes `excluded` intervals (e.g. SLA pauses; must be sorted by start, may be open-ended) from
 * the `source` stream.
 */
export function* subtractIntervals(source: Iterable<Interval>, excluded: readonly Interval[]): Generator<Interval> {
  const ex = [...excluded].filter((e) => e.end > e.start).sort((a, b) => a.start - b.start);
  let i = 0;
  for (const iv of source) {
    let cursor = iv.start;
    while (i < ex.length && ex[i]!.end <= cursor) i++;
    let j = i;
    while (cursor < iv.end) {
      const e = ex[j];
      if (!e || e.start >= iv.end) {
        yield { start: cursor, end: iv.end };
        break;
      }
      if (e.start > cursor) yield { start: cursor, end: e.start };
      cursor = Math.max(cursor, e.end);
      if (cursor === Infinity) return; // open-ended exclusion swallows the rest of time
      j++;
    }
  }
}

/** Instant at which `amountMs` of time from `intervals` has elapsed; `null` if never (open pause). */
export function addAlong(intervals: Iterable<Interval>, amountMs: number): number | null {
  let left = amountMs;
  for (const iv of intervals) {
    const len = iv.end - iv.start;
    // `<=`: a deadline that exactly fills an interval ends at its end (Fri 18:00), not at the next start (Mon 09:00)
    if (left <= len) return iv.start + left;
    left -= len;
  }
  return null;
}

/** Amount of time from `intervals` that lies before `untilMs`. */
export function measureAlong(intervals: Iterable<Interval>, untilMs: number): number {
  let total = 0;
  for (const iv of intervals) {
    if (iv.start >= untilMs) break;
    total += Math.min(iv.end, untilMs) - iv.start;
  }
  return total;
}

/** `startMs` plus `amountMs` of working time. A deadline that lands on the end of a day stays there. */
export function addWorkingTime(cal: TeamCalendar, startMs: number, amountMs: number): number {
  const result = addAlong(workingIntervals(cal, startMs), amountMs);
  if (result === null) throw new Error('unreachable: working intervals are infinite');
  return result;
}

/** Working time between two instants (0 if `toMs <= fromMs`). */
export function workingTimeBetween(cal: TeamCalendar, fromMs: number, toMs: number): number {
  if (toMs <= fromMs) return 0;
  return measureAlong(workingIntervals(cal, fromMs), toMs);
}

/** Standard Mon–Fri calendar, handy for defaults and tests. */
export function weekdaysCalendar(timezone: string, start = '09:00', end = '18:00', holidays: string[] = []): TeamCalendar {
  const day = [{ start, end }];
  return { timezone, weekly: [day, day, day, day, day, [], []], holidays };
}
