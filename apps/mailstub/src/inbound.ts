import { randomUUID } from 'node:crypto';
import { StoredMail } from './store';

/** Payload accepted by the helpdesk at POST /api/inbound/email. */
export interface InboundPayload {
  messageId: string;
  from: string;
  fromName?: string | null;
  to: string;
  subject: string;
  inReplyTo?: string | null;
  references?: string[];
  headers: Record<string, string>;
  text: string;
  attachments?: { filename: string; contentType: string; content: string }[];
}

export interface ComposeInput {
  from: string;
  fromName?: string;
  to?: string;
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string[];
  messageId?: string;
  headers?: Record<string, string>;
  attachments?: InboundPayload['attachments'];
}

export function newMessageId(domain = 'customer.example'): string {
  return `<${randomUUID()}@${domain}>`;
}

export function compose(input: ComposeInput, defaultTo: string): InboundPayload {
  const domain = input.from.split('@')[1] ?? 'customer.example';
  return {
    messageId: input.messageId || newMessageId(domain),
    from: input.from,
    fromName: input.fromName ?? null,
    to: input.to || defaultTo,
    subject: input.subject,
    inReplyTo: input.inReplyTo || null,
    references: input.references ?? (input.inReplyTo ? [input.inReplyTo] : []),
    headers: { date: new Date().toUTCString(), ...(input.headers ?? {}) },
    text: input.text,
    attachments: input.attachments ?? [],
  };
}

/** What the customer's mail server sends back to an outgoing mail in chaos mode. */
export function autoResponse(kind: 'auto_reply' | 'bounce', original: StoredMail, supportAddress: string): ComposeInput {
  const customer = original.to[0] ?? 'customer@example.com';
  if (kind === 'auto_reply') {
    return {
      from: customer,
      to: supportAddress,
      subject: `Automatic reply: ${original.subject}`,
      text: 'I am out of the office until Monday. Ця відповідь надіслана автоматично.',
      inReplyTo: original.messageId,
      headers: { 'auto-submitted': 'auto-replied', 'x-autoreply': 'yes' },
    };
  }
  return {
    from: 'mailer-daemon@mx.customer.example',
    to: supportAddress,
    subject: 'Undelivered Mail Returned to Sender',
    text: `This is the mail system. Your message to <${customer}> could not be delivered: mailbox unavailable.`,
    inReplyTo: original.messageId,
    headers: { 'content-type': 'multipart/report; report-type=delivery-status', 'return-path': '<>' },
  };
}

/**
 * Posts the mail to the helpdesk. With `copies` = 2 both requests leave at the same moment, to
 * different api copies when several URLs are configured: the double delivery of chaos mode.
 */
export async function deliver(
  payload: InboundPayload,
  urls: string[],
  copies: number,
  secret: string,
): Promise<{ url: string; status: number | string }[]> {
  // one copy: any api copy; several: distinct copies, all at once
  const offset = Math.floor(Math.random() * urls.length);
  const targets = Array.from({ length: copies }, (_, i) => urls[(offset + i) % urls.length]!);
  return Promise.all(
    targets.map(async (url) => {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-inbound-secret': secret },
          body: JSON.stringify(payload),
        });
        return { url, status: res.status };
      } catch (err) {
        return { url, status: err instanceof Error ? err.message : String(err) };
      }
    }),
  );
}
