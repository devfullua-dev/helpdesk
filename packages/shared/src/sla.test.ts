import { describe, expect, it } from 'vitest';
import { weekdaysCalendar, workingTimeBetween } from './calendar';
import { computeSla, resolutionRemainingMs, SlaInput } from './sla';
import { at, local } from './test-utils';

const H = 3_600_000;
const KYIV = 'Europe/Kyiv';
const WARSAW = 'Europe/Warsaw';

describe('computeSla', () => {
  it('#3 high on Friday 16:00 Kyiv, team 09:00–18:00 → first response Monday 11:00', () => {
    const sla = computeSla({ createdAt: at('2027-01-15T16:00', KYIV), priority: 'high', calendar: weekdaysCalendar(KYIV) });
    expect(local(sla.firstResponse.dueAt, KYIV)).toBe('2027-01-18T11:00+02:00');
    // 1 working day = 9 h: 2 h on Friday + 7 h on Monday
    expect(local(sla.resolution.dueAt, KYIV)).toBe('2027-01-18T16:00+02:00');
    // 80 % of 4 h = 3 h 12 min: 2 h Friday + 1 h 12 min Monday
    expect(local(sla.firstResponse.warnAt, KYIV)).toBe('2027-01-18T10:12+02:00');
  });

  it.each([
    [KYIV, '+03:00'],
    [WARSAW, '+02:00'],
  ])('#4 normal created on Saturday before the DST change, Monday is a holiday (%s)', (zone, offset) => {
    const calendar = weekdaysCalendar(zone, '09:00', '18:00', ['2027-03-29']);
    const createdAt = at('2027-03-27T10:00', zone);
    const sla = computeSla({ createdAt, priority: 'normal', calendar });
    // Sat, Sun: no work; Sun night: clocks jump; Mon: holiday → Tuesday 09:00 + 8 h, summer offset
    expect(local(sla.firstResponse.dueAt, zone)).toBe(`2027-03-30T17:00${offset}`);
    // 3 working days × 9 h = 27 h = Tue + Wed + Thu
    expect(local(sla.resolution.dueAt, zone)).toBe(`2027-04-01T18:00${offset}`);
    // the real elapsed time is one hour shorter than the wall-clock difference
    expect(sla.firstResponse.dueAt! - createdAt).toBe((3 * 24 + 7) * H - H);
  });

  it('#5 two hours in waiting_customer shift the resolution deadline by exactly two hours', () => {
    // high, Monday 12:00 → due Tuesday 12:00; 2 h of waiting inside working hours → Tuesday 14:00
    const base: SlaInput = { createdAt: at('2027-01-18T12:00', KYIV), priority: 'high', calendar: weekdaysCalendar(KYIV) };
    const pause = { start: at('2027-01-18T14:00', KYIV), end: at('2027-01-18T16:00', KYIV) };
    const plain = computeSla(base);
    const paused = computeSla({ ...base, pauses: [pause] });
    expect(local(plain.resolution.dueAt, KYIV)).toBe('2027-01-19T12:00+02:00');
    expect(paused.resolution.dueAt! - plain.resolution.dueAt!).toBe(2 * H);
    expect(paused.resolution.warnAt! - plain.resolution.warnAt!).toBe(2 * H);
    // the first-response clock never pauses
    expect(paused.firstResponse).toEqual(plain.firstResponse);
  });

  it('the shift is two *working* hours even when it carries the deadline over the night', () => {
    // normal, Monday 09:00 → due Wednesday 18:00 sharp; +2 working hours → Thursday 11:00
    const calendar = weekdaysCalendar(KYIV);
    const base: SlaInput = { createdAt: at('2027-01-18T09:00', KYIV), priority: 'normal', calendar };
    const plain = computeSla(base);
    const paused = computeSla({ ...base, pauses: [{ start: at('2027-01-18T11:00', KYIV), end: at('2027-01-18T13:00', KYIV) }] });
    expect(local(paused.resolution.dueAt, KYIV)).toBe('2027-01-21T11:00+02:00');
    expect(workingTimeBetween(calendar, plain.resolution.dueAt!, paused.resolution.dueAt!)).toBe(2 * H);
  });

  it('urgent: a 2-hour pause is 2 wall-clock hours, at night too', () => {
    const base: SlaInput = { createdAt: at('2027-01-18T22:00', KYIV), priority: 'urgent', calendar: weekdaysCalendar(KYIV) };
    const paused = computeSla({ ...base, pauses: [{ start: at('2027-01-18T23:00', KYIV), end: at('2027-01-19T01:00', KYIV) }] });
    expect(paused.resolution.dueAt! - computeSla(base).resolution.dueAt!).toBe(2 * H);
  });

  it('a pause outside working hours does not move the deadline', () => {
    const base: SlaInput = { createdAt: at('2027-01-18T09:00', KYIV), priority: 'normal', calendar: weekdaysCalendar(KYIV) };
    const overnight = computeSla({ ...base, pauses: [{ start: at('2027-01-18T18:00', KYIV), end: at('2027-01-19T09:00', KYIV) }] });
    expect(overnight.resolution.dueAt).toBe(computeSla(base).resolution.dueAt);
  });

  it('an open pause freezes the resolution clock', () => {
    const input: SlaInput = {
      createdAt: at('2027-01-18T09:00', KYIV),
      priority: 'high',
      calendar: weekdaysCalendar(KYIV),
      pauses: [{ start: at('2027-01-18T12:00', KYIV), end: null }],
    };
    const sla = computeSla(input);
    expect(sla.resolution.paused).toBe(true);
    expect(sla.resolution.dueAt).toBeNull();
    // 3 h used of 9 → 6 h left, at noon and a week later alike
    expect(resolutionRemainingMs(input, at('2027-01-18T12:00', KYIV))).toBe(6 * H);
    expect(resolutionRemainingMs(input, at('2027-01-25T12:00', KYIV))).toBe(6 * H);
  });

  it('remaining time goes negative when overdue', () => {
    const input: SlaInput = { createdAt: at('2027-01-18T09:00', KYIV), priority: 'high', calendar: weekdaysCalendar(KYIV) };
    expect(resolutionRemainingMs(input, at('2027-01-19T10:00', KYIV))).toBe(-H);
  });

  it('urgent runs round the clock, ignores holidays and survives the DST night in real hours', () => {
    const calendar = weekdaysCalendar(KYIV, '09:00', '18:00', ['2027-03-28']);
    const createdAt = at('2027-03-28T02:30', KYIV);
    const sla = computeSla({ createdAt, priority: 'urgent', calendar });
    expect(sla.firstResponse.dueAt! - createdAt).toBe(H);
    expect(local(sla.firstResponse.dueAt, KYIV)).toBe('2027-03-28T04:30+03:00');
    expect(sla.resolution.dueAt! - createdAt).toBe(4 * H);
  });

  it('low: 2 / 5 working days', () => {
    const sla = computeSla({ createdAt: at('2027-01-18T09:00', KYIV), priority: 'low', calendar: weekdaysCalendar(KYIV) });
    expect(local(sla.firstResponse.dueAt, KYIV)).toBe('2027-01-19T18:00+02:00');
    expect(local(sla.resolution.dueAt, KYIV)).toBe('2027-01-22T18:00+02:00');
  });

  it('priority and team changes are a recompute from the creation time by the new rules', () => {
    const createdAt = at('2027-01-15T16:00', KYIV);
    const asNormalKyiv = computeSla({ createdAt, priority: 'normal', calendar: weekdaysCalendar(KYIV) });
    const asUrgent = computeSla({ createdAt, priority: 'urgent', calendar: weekdaysCalendar(KYIV) });
    const asNormalWarsaw = computeSla({ createdAt, priority: 'normal', calendar: weekdaysCalendar(WARSAW) });
    expect(asUrgent.firstResponse.dueAt).toBe(createdAt + H);
    expect(local(asNormalKyiv.firstResponse.dueAt, KYIV)).toBe('2027-01-18T15:00+02:00');
    // Warsaw is an hour behind: Friday 15:00–18:00 Warsaw time counts, so the deadline is Monday 14:00 Warsaw
    expect(local(asNormalWarsaw.firstResponse.dueAt, WARSAW)).toBe('2027-01-18T14:00+01:00');
  });
});
