/**
 * Human ticket reference `HD-123456`. Outgoing subjects carry `[#HD-123456]`; an inbound mail whose
 * threading headers are missing or unknown is still attached by this token.
 */
const PREFIX = 'HD-';

export function formatTicketRef(number: number): string {
  return `${PREFIX}${String(number).padStart(6, '0')}`;
}

export function subjectWithRef(subject: string, number: number): string {
  const tag = `[#${formatTicketRef(number)}]`;
  return subject.includes(tag) ? subject : `${subject} ${tag}`.trim();
}

/**
 * Subject without any `[#HD-…]` token. A new ticket must not carry another ticket's number: a reply
 * without threading headers would otherwise be matched to that (closed) ticket again.
 */
export function stripTicketRefs(subject: string): string {
  return subject.replace(/\s*\[#HD-\d{1,12}\]/gi, '').replace(/\s{2,}/g, ' ').trim();
}

/** Ticket number from a subject like `Re: Re: Order lost [#HD-000123]`; `null` if none. */
export function parseTicketRef(subject: string): number | null {
  const m = /\[#HD-(\d{1,12})\]/i.exec(subject);
  return m ? Number(m[1]) : null;
}

/** Ticket number from free text typed into search: `HD-123`, `#123` or `123`. */
export function parseTicketQuery(query: string): number | null {
  const m = /^\s*(?:#|HD-)?(\d{1,12})\s*$/i.exec(query);
  return m ? Number(m[1]) : null;
}
