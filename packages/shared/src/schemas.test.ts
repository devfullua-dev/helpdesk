import { describe, expect, it } from 'vitest';
import { AgentReplySchema, CreateTicketFormSchema, ReportQuerySchema, TeamCalendarSchema } from './schemas';
import { formatTicketRef, parseTicketQuery, parseTicketRef, stripTicketRefs, subjectWithRef } from './ticket-ref';

const day = [{ start: '09:00', end: '18:00' }];

describe('schemas', () => {
  it('reports field paths for a broken calendar', () => {
    const r = TeamCalendarSchema.safeParse({
      timezone: 'Europe/Atlantis',
      weekly: [[{ start: '10:00', end: '09:00' }], day, day, day, [{ start: '09:00', end: '13:00' }, { start: '12:00', end: '18:00' }], [], []],
    });
    expect(r.success).toBe(false);
    const paths = r.error!.issues.map((i) => i.path.join('.'));
    expect(paths).toEqual(expect.arrayContaining(['timezone', 'weekly.0.0.end', 'weekly.4']));
  });

  it('accepts a valid calendar and defaults holidays', () => {
    const r = TeamCalendarSchema.parse({ timezone: 'Europe/Kyiv', weekly: [day, day, day, day, day, [], []] });
    expect(r.holidays).toEqual([]);
  });

  it('normalises e-mail and trims text', () => {
    const r = CreateTicketFormSchema.parse({ email: 'Ann@Example.COM', subject: '  Hi ', body: 'text' });
    expect(r).toMatchObject({ email: 'ann@example.com', subject: 'Hi' });
    expect(CreateTicketFormSchema.safeParse({ email: 'x', subject: '', body: '' }).error!.issues).toHaveLength(3);
  });

  it('agent reply defaults confirm to false', () => {
    expect(AgentReplySchema.parse({ body: 'ok', kind: 'reply', lastSeenMessageId: 5 }).confirm).toBe(false);
  });

  it('report period must be ordered', () => {
    expect(ReportQuerySchema.safeParse({ from: '2027-02-01', to: '2027-01-01' }).error!.issues[0]!.path).toEqual(['to']);
  });
});

describe('ticket reference', () => {
  it('round-trips through the subject', () => {
    const subject = subjectWithRef('Order lost', 123);
    expect(subject).toBe(`Order lost [#${formatTicketRef(123)}]`);
    expect(parseTicketRef(`Re: RE: ${subject}`)).toBe(123);
    expect(subjectWithRef(subject, 123)).toBe(subject);
    expect(parseTicketRef('Order lost')).toBeNull();
  });

  it('a new ticket drops the numbers of other tickets from its subject', () => {
    expect(stripTicketRefs('Re: Order lost [#HD-000123]')).toBe('Re: Order lost');
    expect(stripTicketRefs('[#hd-7] Re: x [#HD-000123] y')).toBe('Re: x y');
    expect(stripTicketRefs('[#HD-000123]')).toBe('');
  });

  it('parses search input', () => {
    expect(parseTicketQuery('HD-000042')).toBe(42);
    expect(parseTicketQuery('#42')).toBe(42);
    expect(parseTicketQuery('refund 42')).toBeNull();
  });
});
