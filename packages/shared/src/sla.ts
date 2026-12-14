import {
  addAlong,
  continuousIntervals,
  dayLengthMs,
  Interval,
  measureAlong,
  subtractIntervals,
  TeamCalendar,
  workingIntervals,
} from './calendar';
import { Priority } from './enums';

/**
 * SLA rules from the brief:
 *   urgent: first response 1 h, resolution 4 h, round the clock
 *   high:   4 h / 1 working day
 *   normal: 8 h / 3 working days
 *   low:    2 working days / 5 working days
 * Hours of non-urgent priorities are working hours of the team calendar.
 */
export type SlaTarget = { hours: number } | { workingDays: number };

export interface SlaPolicy {
  firstResponse: SlaTarget;
  resolution: SlaTarget;
  /** true → wall-clock time, ignores team hours and holidays. */
  roundTheClock: boolean;
}

export const SLA_POLICIES: Record<Priority, SlaPolicy> = {
  urgent: { firstResponse: { hours: 1 }, resolution: { hours: 4 }, roundTheClock: true },
  high: { firstResponse: { hours: 4 }, resolution: { workingDays: 1 }, roundTheClock: false },
  normal: { firstResponse: { hours: 8 }, resolution: { workingDays: 3 }, roundTheClock: false },
  low: { firstResponse: { workingDays: 2 }, resolution: { workingDays: 5 }, roundTheClock: false },
};

export const DEFAULT_WARN_RATIO = 0.8;
const HOUR = 3_600_000;

/** A period in `waiting_customer`; `end: null` while it is still going on. */
export interface SlaPause {
  start: number;
  end: number | null;
}

export interface SlaInput {
  createdAt: number;
  priority: Priority;
  calendar: TeamCalendar;
  /** Pauses of the resolution clock (any order). */
  pauses?: readonly SlaPause[];
  warnRatio?: number;
}

export interface SlaClock {
  /** Deadline; `null` while the clock is paused and the deadline lies beyond the pause start. */
  dueAt: number | null;
  /** 80 % point; `null` under the same condition. */
  warnAt: number | null;
  /** Total budget of this clock in its own time units (working or wall-clock ms). */
  budgetMs: number;
}

export interface SlaDeadlines {
  firstResponse: SlaClock;
  resolution: SlaClock & { paused: boolean };
}

export function targetMs(target: SlaTarget, calendar: TeamCalendar): number {
  return 'hours' in target ? target.hours * HOUR : target.workingDays * dayLengthMs(calendar);
}

function timeline(input: SlaInput, from: number): Iterable<Interval> {
  return SLA_POLICIES[input.priority].roundTheClock ? continuousIntervals(from) : workingIntervals(input.calendar, from);
}

function pauseIntervals(pauses: readonly SlaPause[] = []): Interval[] {
  return pauses.map((p) => ({ start: p.start, end: p.end ?? Infinity }));
}

function clock(input: SlaInput, budgetMs: number, excluded: Interval[]): SlaClock {
  const ratio = input.warnRatio ?? DEFAULT_WARN_RATIO;
  const along = (amount: number) => addAlong(subtractIntervals(timeline(input, input.createdAt), excluded), amount);
  return { budgetMs, dueAt: along(budgetMs), warnAt: along(Math.round(budgetMs * ratio)) };
}

/**
 * Deadlines of both SLA clocks. Pure function of the ticket's creation time, current priority,
 * current team calendar and pause history — so a change of priority or team is simply a recompute
 * "from the creation time by the new rules".
 *
 * Pauses stop only the resolution clock and only for the working time they overlap: a 2-hour pause
 * inside working hours shifts the deadline by exactly 2 hours, a pause overnight shifts nothing.
 */
export function computeSla(input: SlaInput): SlaDeadlines {
  const policy = SLA_POLICIES[input.priority];
  const pauses = pauseIntervals(input.pauses);
  const firstResponse = clock(input, targetMs(policy.firstResponse, input.calendar), []);
  const resolution = clock(input, targetMs(policy.resolution, input.calendar), pauses);
  return { firstResponse, resolution: { ...resolution, paused: pauses.some((p) => p.end === Infinity) } };
}

/**
 * Remaining budget of the resolution clock at `nowMs` (negative when overdue), in clock time units.
 * While paused this is frozen at its value when the pause started — what the agent UI shows.
 */
export function resolutionRemainingMs(input: SlaInput, nowMs: number): number {
  const policy = SLA_POLICIES[input.priority];
  const budget = targetMs(policy.resolution, input.calendar);
  const used = measureAlong(subtractIntervals(timeline(input, input.createdAt), pauseIntervals(input.pauses)), nowMs);
  return budget - used;
}

/** Duration of a ticket's clock used up to `nowMs` (for reports: "time to first response" in working time). */
export function elapsedClockMs(input: SlaInput, untilMs: number, withPauses: boolean): number {
  const excluded = withPauses ? pauseIntervals(input.pauses) : [];
  return measureAlong(subtractIntervals(timeline(input, input.createdAt), excluded), untilMs);
}
