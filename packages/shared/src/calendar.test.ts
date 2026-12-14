import { describe, expect, it } from 'vitest';
import {
  addWorkingTime,
  dayLengthMs,
  subtractIntervals,
  TeamCalendar,
  weekdaysCalendar,
  workingIntervals,
  workingTimeBetween,
} from './calendar';
import { at, local } from './test-utils';

const H = 3_600_000;
const KYIV = 'Europe/Kyiv';
const WARSAW = 'Europe/Warsaw';
const kyiv = weekdaysCalendar(KYIV);

describe('addWorkingTime', () => {
  it('carries over the weekend: Friday 16:00 + 4 h → Monday 11:00 (acceptance #3)', () => {
    expect(local(addWorkingTime(kyiv, at('2027-01-15T16:00', KYIV), 4 * H), KYIV)).toBe('2027-01-18T11:00+02:00');
  });

  it('a deadline that fills the day ends at 18:00, not on the next morning', () => {
    expect(local(addWorkingTime(kyiv, at('2027-01-15T14:00', KYIV), 4 * H), KYIV)).toBe('2027-01-15T18:00+02:00');
  });

  it('starts counting at the next opening when created out of hours', () => {
    expect(local(addWorkingTime(kyiv, at('2027-01-16T10:00', KYIV), H), KYIV)).toBe('2027-01-18T10:00+02:00');
    expect(local(addWorkingTime(kyiv, at('2027-01-14T21:30', KYIV), H), KYIV)).toBe('2027-01-15T10:00+02:00');
  });

  it('skips holidays of the team', () => {
    const cal = weekdaysCalendar(KYIV, '09:00', '18:00', ['2027-01-18']);
    expect(local(addWorkingTime(cal, at('2027-01-15T16:00', KYIV), 4 * H), KYIV)).toBe('2027-01-19T11:00+02:00');
  });

  it('keeps 09:00 local on both sides of the spring DST change (UTC offset moves)', () => {
    // Friday 17:00 EET + 2 h → Monday 10:00 EEST: the Sunday change does not leak into working time
    const due = addWorkingTime(kyiv, at('2027-03-26T17:00', KYIV), 2 * H);
    expect(local(due, KYIV)).toBe('2027-03-29T10:00+03:00');
  });

  it('works with several ranges a day (lunch break)', () => {
    const day = [{ start: '09:00', end: '13:00' }, { start: '14:00', end: '18:00' }];
    const cal: TeamCalendar = { timezone: WARSAW, weekly: [day, day, day, day, day, [], []], holidays: [] };
    expect(local(addWorkingTime(cal, at('2027-01-15T12:00', WARSAW), 2 * H), WARSAW)).toBe('2027-01-15T15:00+01:00');
    expect(dayLengthMs(cal)).toBe(8 * H);
  });
});

describe('DST in round-the-clock calendars', () => {
  const allDay = [{ start: '00:00', end: '24:00' }];
  const warsaw24: TeamCalendar = { timezone: WARSAW, weekly: Array.from({ length: 7 }, () => allDay), holidays: [] };

  it('the autumn change day has 25 working hours, the spring one 23', () => {
    expect(workingTimeBetween(warsaw24, at('2027-10-31T00:00', WARSAW), at('2027-11-01T00:00', WARSAW))).toBe(25 * H);
    expect(workingTimeBetween(warsaw24, at('2027-03-28T00:00', WARSAW), at('2027-03-29T00:00', WARSAW))).toBe(23 * H);
  });

  it('a night shift across the skipped hour is one hour shorter', () => {
    const night = [{ start: '00:00', end: '06:00' }];
    const cal: TeamCalendar = { timezone: KYIV, weekly: [[], [], [], [], [], [], night], holidays: [] };
    const from = at('2027-03-28T00:00', KYIV);
    expect(workingTimeBetween(cal, from, at('2027-03-28T12:00', KYIV))).toBe(5 * H);
  });
});

describe('workingIntervals', () => {
  it('fails loudly for a calendar without working time instead of looping forever', () => {
    const none: TeamCalendar = { timezone: KYIV, weekly: [[], [], [], [], [], [], []], holidays: [] };
    expect(() => workingIntervals(none, 0).next()).toThrow(/no working time/);
  });

  it('rejects unknown zones', () => {
    expect(() => workingIntervals({ ...kyiv, timezone: 'Mars/Olympus' }, 0).next()).toThrow(/time zone/);
  });
});

describe('subtractIntervals', () => {
  const src = [{ start: 0, end: 10 }, { start: 20, end: 30 }];
  it('cuts holes, spans gaps and handles open-ended exclusions', () => {
    expect([...subtractIntervals(src, [{ start: 5, end: 25 }])]).toEqual([{ start: 0, end: 5 }, { start: 25, end: 30 }]);
    expect([...subtractIntervals(src, [{ start: 2, end: 3 }, { start: 22, end: 24 }])]).toEqual([
      { start: 0, end: 2 }, { start: 3, end: 10 }, { start: 20, end: 22 }, { start: 24, end: 30 },
    ]);
    expect([...subtractIntervals(src, [{ start: 8, end: Infinity }])]).toEqual([{ start: 0, end: 8 }]);
    expect([...subtractIntervals(src, [])]).toEqual(src);
  });
});
