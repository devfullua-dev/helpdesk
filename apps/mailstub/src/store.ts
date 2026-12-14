/** In-memory mailbox of the stub. Every SMTP delivery is recorded, duplicates included. */

export interface StoredMail {
  id: number;
  messageId: string;
  from: string;
  to: string[];
  subject: string;
  text: string;
  /** all headers as received, lower-cased names */
  headers: Record<string, string>;
  receivedAt: string;
  /** how many times a mail with this Message-ID arrived (must stay 1: exactly-once delivery) */
  deliveries: number;
}

export interface InboundLogEntry {
  id: number;
  messageId: string;
  from: string;
  to: string;
  subject: string;
  kind: 'manual' | 'auto_reply' | 'bounce';
  copies: number;
  results: { url: string; status: number | string }[];
  sentAt: string;
}

export class MailStore {
  private outgoing: StoredMail[] = [];
  private byMessageId = new Map<string, StoredMail>();
  private inbound: InboundLogEntry[] = [];
  private seq = 0;

  addOutgoing(mail: Omit<StoredMail, 'id' | 'deliveries' | 'receivedAt'>): StoredMail {
    const existing = this.byMessageId.get(mail.messageId);
    if (existing) {
      existing.deliveries += 1;
      return existing;
    }
    const stored: StoredMail = { ...mail, id: ++this.seq, deliveries: 1, receivedAt: new Date().toISOString() };
    this.outgoing.push(stored);
    this.byMessageId.set(mail.messageId, stored);
    return stored;
  }

  listOutgoing(filter: { to?: string; subject?: string } = {}): StoredMail[] {
    const to = filter.to?.toLowerCase();
    return this.outgoing
      .filter((m) => !to || m.to.some((t) => t.toLowerCase() === to))
      .filter((m) => !filter.subject || m.subject.includes(filter.subject))
      .slice()
      .reverse();
  }

  getOutgoing(id: number): StoredMail | undefined {
    return this.outgoing.find((m) => m.id === id);
  }

  logInbound(entry: Omit<InboundLogEntry, 'id' | 'sentAt'>): InboundLogEntry {
    const e: InboundLogEntry = { ...entry, id: ++this.seq, sentAt: new Date().toISOString() };
    this.inbound.push(e);
    if (this.inbound.length > 5000) this.inbound.shift();
    return e;
  }

  listInbound(): InboundLogEntry[] {
    return this.inbound.slice().reverse();
  }

  clear(): void {
    this.outgoing = [];
    this.byMessageId.clear();
    this.inbound = [];
  }
}
