import { Prisma, PrismaClient, Ticket } from '@prisma/client';
import { parseTicketRef } from '@helpdesk/shared';
import { MAX_ATTACHMENTS_BYTES } from '@helpdesk/shared';
import { sha256 } from '../crypto';
import { Ctx } from '../db';
import { AppError } from '../errors';
import { recordEvent, SYSTEM } from '../events';
import { recordJobFailure } from '../jobs';
import { addCustomerMessage, createTicket } from '../tickets/service';
import { lockTicket } from '../tickets/core';
import { ticketIdFromMessageId } from './outbound';

export interface InboundAttachment {
  filename: string;
  contentType: string;
  /** base64 */
  content: string;
}

export interface InboundMail {
  messageId?: string | null;
  from: string;
  fromName?: string | null;
  to: string;
  subject: string;
  inReplyTo?: string | null;
  references?: string[];
  /** lower-cased header name → value */
  headers: Record<string, string>;
  text: string;
  attachments?: InboundAttachment[];
}

export function normalizeMessageId(id: string | null | undefined): string | null {
  if (!id) return null;
  const trimmed = id.trim();
  if (!trimmed) return null;
  const inner = trimmed.replace(/^<|>$/g, '').trim().toLowerCase();
  return inner ? `<${inner}>` : null;
}

/** Double delivery is the same mail: Message-ID, or a content hash when the header is missing. */
export function dedupeKey(mail: InboundMail): string {
  const mid = normalizeMessageId(mail.messageId);
  if (mid) return `mid:${mid}`;
  return `sha256:${sha256([mail.from.toLowerCase(), mail.to.toLowerCase(), mail.subject, mail.headers.date ?? '', mail.text].join('\n'))}`;
}

/**
 * Stores an inbound mail once. Concurrent deliveries of the same mail (chaos mode, both api copies)
 * race on the UNIQUE dedupe_key: exactly one INSERT wins, the others get `duplicate: true`.
 * Processing happens later (worker), keyed by the returned id.
 */
export async function ingestInbound(prisma: PrismaClient, mail: InboundMail): Promise<{ id: number; duplicate: boolean }> {
  const attachments = mail.attachments ?? [];
  const buffers = attachments.map((a) => Buffer.from(a.content, 'base64'));
  const total = buffers.reduce((s, b) => s + b.length, 0);
  if (total > MAX_ATTACHMENTS_BYTES) throw new AppError('PAYLOAD_TOO_LARGE', 413, 'Вкладення більші за 10 МБ');
  const key = dedupeKey(mail);
  return prisma.$transaction(async (tx) => {
    const inserted = await tx.$queryRaw<{ id: number }[]>`
      INSERT INTO inbound_emails (dedupe_key, message_id, from_address, from_name, to_address, subject, in_reply_to, "references", headers, text_body, received_at)
      VALUES (${key}, ${normalizeMessageId(mail.messageId)}, ${mail.from.trim().toLowerCase()}, ${mail.fromName ?? null},
              ${mail.to.trim().toLowerCase()}, ${mail.subject.slice(0, 1000)}, ${normalizeMessageId(mail.inReplyTo)},
              ${(mail.references ?? []).map(normalizeMessageId).filter((x): x is string => !!x)}::text[],
              ${JSON.stringify(mail.headers)}::jsonb, ${mail.text}, app_now())
      ON CONFLICT (dedupe_key) DO NOTHING
      RETURNING id`;
    if (inserted.length === 0) {
      const existing = await tx.inboundEmail.findUniqueOrThrow({ where: { dedupeKey: key }, select: { id: true } });
      return { id: existing.id, duplicate: true };
    }
    const id = inserted[0]!.id;
    for (let i = 0; i < attachments.length; i++) {
      const a = attachments[i]!;
      const data = buffers[i]!;
      const hash = sha256(data);
      await tx.$executeRaw`INSERT INTO attachment_blobs (sha256, data, size) VALUES (${hash}, ${data}, ${data.length}) ON CONFLICT DO NOTHING`;
      await tx.attachment.create({
        data: { inboundEmailId: id, filename: a.filename.slice(0, 255), contentType: a.contentType.slice(0, 255), size: data.length, sha256: hash },
      });
    }
    return { id, duplicate: false };
  });
}

export type AutoKind = 'auto_reply' | 'bounce' | null;

/**
 * Auto-replies and delivery failures (RFC 3834 Auto-Submitted, common vendor headers, DSN reports,
 * mailer-daemon senders, empty Return-Path). They never open or reopen a ticket.
 */
export function classifyAutomatic(mail: Pick<InboundMail, 'from' | 'subject' | 'headers'>): AutoKind {
  const h = mail.headers;
  const from = mail.from.toLowerCase();
  const contentType = (h['content-type'] ?? '').toLowerCase();
  if (contentType.includes('multipart/report') || contentType.includes('delivery-status')) return 'bounce';
  if (/^(mailer-daemon|postmaster)@/.test(from)) return 'bounce';
  if ((h['return-path'] ?? '').trim() === '<>') return 'bounce';
  if (/^(undeliver(ed|able)|delivery status notification|mail delivery failed|returned mail)/i.test(mail.subject.trim())) return 'bounce';
  const autoSubmitted = (h['auto-submitted'] ?? '').toLowerCase().trim();
  if (autoSubmitted && autoSubmitted !== 'no') return 'auto_reply';
  if (h['x-autoreply'] || h['x-autorespond'] || h['x-auto-response-suppress']?.toLowerCase().includes('all')) return 'auto_reply';
  if (/^(bulk|junk|list|auto_reply)$/i.test((h['precedence'] ?? '').trim())) return 'auto_reply';
  if (/^(auto(matic)?[ -]?reply|out of (the )?office|автовідповідь|автоответ)/i.test(mail.subject.trim())) return 'auto_reply';
  return null;
}

/**
 * Ticket the mail answers: thread ids (In-Reply-To, then References, newest first) through the
 * inbound thread table or our own outgoing Message-ID format, then the [#HD-…] token in the subject.
 * A merged duplicate resolves to its main ticket.
 */
async function findThreadTicket(ctx: Ctx, mail: { inReplyTo: string | null; references: string[]; subject: string }): Promise<number | null> {
  const ids = [mail.inReplyTo, ...[...mail.references].reverse()].filter((x): x is string => !!x);
  for (const mid of ids) {
    const own = ticketIdFromMessageId(mid);
    if (own) return own;
    const row = await ctx.tx.emailThread.findUnique({ where: { messageId: mid } });
    if (row) return row.ticketId;
  }
  return parseTicketRef(mail.subject);
}

async function followMerge(ctx: Ctx, ticketId: number): Promise<Ticket | null> {
  const t = await ctx.tx.ticket.findUnique({ where: { id: ticketId } });
  if (!t) return null;
  return t.mergedIntoId ? ctx.tx.ticket.findUnique({ where: { id: t.mergedIntoId } }) : t;
}

export type InboundOutcome = 'new_ticket' | 'reply' | 'reopened' | 'followup_ticket' | 'auto_reply' | 'bounce';

/**
 * Turns a stored inbound mail into a ticket or a message. Runs under a row lock on the inbound row
 * and finishes by setting processed_at in the same transaction, so a crash (kill -9) mid-way rolls
 * everything back and a retry starts clean; a retry after success is a no-op. UNIQUE
 * messages.inbound_email_id backs this up: one mail can never become two messages.
 */
export async function processInbound(ctx: Ctx, inboundId: number): Promise<{ outcome: InboundOutcome; ticketId: number | null }> {
  const [lockedRow] = await ctx.tx.$queryRaw<{ id: number }[]>`SELECT id FROM inbound_emails WHERE id = ${inboundId} FOR UPDATE`;
  if (!lockedRow) throw new AppError('NOT_FOUND', 404, 'Лист не знайдено');
  const mail = await ctx.tx.inboundEmail.findUniqueOrThrow({ where: { id: inboundId } });
  if (mail.processedAt) return { outcome: mail.outcome as InboundOutcome, ticketId: mail.ticketId };

  const headers = mail.headers as Record<string, string>;
  const auto = classifyAutomatic({ from: mail.fromAddress, subject: mail.subject, headers });
  const threadTicketId = await findThreadTicket(ctx, mail);
  let related = threadTicketId ? await followMerge(ctx, threadTicketId) : null;
  // a thread id or subject token only counts when the mail comes from that ticket's customer
  if (related) {
    const customer = await ctx.tx.customer.findUnique({ where: { id: related.customerId } });
    if (!auto && customer?.email !== mail.fromAddress) related = null;
  }

  let outcome: InboundOutcome;
  let ticketId: number | null = null;

  if (auto) {
    outcome = auto;
    if (related) {
      ticketId = related.id;
      await recordEvent(ctx, related, auto === 'bounce' ? 'mail_bounced' : 'auto_reply_received', SYSTEM, {
        inboundEmailId: mail.id,
        from: mail.fromAddress,
        subject: mail.subject,
      });
    }
  } else if (related && related.status !== 'closed') {
    const ticket = await lockTicket(ctx, related.id);
    const wasResolved = ticket.status === 'resolved';
    const res = await addCustomerMessage(ctx, ticket, { customerId: ticket.customerId, body: mail.textBody, inboundEmailId: mail.id, via: 'email' });
    await attach(ctx, mail.id, res.message.id);
    outcome = wasResolved ? 'reopened' : 'reply';
    ticketId = ticket.id;
  } else {
    const created = await createTicket(ctx, {
      customer: { email: mail.fromAddress, name: mail.fromName },
      subject: mail.subject,
      body: mail.textBody,
      channel: 'email',
      toAddress: mail.toAddress,
      parentTicketId: related?.id ?? null,
      inboundEmailId: mail.id,
    });
    await attach(ctx, mail.id, created.message.id);
    outcome = related ? 'followup_ticket' : 'new_ticket';
    ticketId = created.ticket.id;
  }

  if (mail.messageId && ticketId && !auto) {
    await ctx.tx.$executeRaw`
      INSERT INTO email_threads (message_id, ticket_id, created_at) VALUES (${mail.messageId}, ${ticketId}, ${ctx.now})
      ON CONFLICT (message_id) DO NOTHING`;
  }
  await ctx.tx.inboundEmail.update({
    where: { id: mail.id },
    data: { processedAt: ctx.now, outcome, ticketId, attempts: { increment: 1 }, lastError: null },
  });
  return { outcome, ticketId };
}

async function attach(ctx: Ctx, inboundId: number, messageId: number): Promise<void> {
  await ctx.tx.attachment.updateMany({ where: { inboundEmailId: inboundId }, data: { messageId } });
}

export const INBOUND_MAX_ATTEMPTS = 10;

/** Inbound mail stored but not processed yet (after a crash or a lost queue); poison mails are skipped. */
export async function unprocessedInbound(prisma: PrismaClient | Prisma.TransactionClient, limit = 500): Promise<number[]> {
  const rows = await prisma.$queryRaw<{ id: number }[]>`
    SELECT id FROM inbound_emails WHERE processed_at IS NULL AND attempts < ${INBOUND_MAX_ATTEMPTS} ORDER BY id LIMIT ${limit}`;
  return rows.map((r) => r.id);
}

/**
 * A processing attempt failed (its transaction rolled back). Counted outside that transaction; after
 * INBOUND_MAX_ATTEMPTS the sweeper stops retrying and the mail is listed for the administrator.
 */
export async function markInboundFailed(prisma: PrismaClient, inboundId: number, error: string): Promise<void> {
  const rows = await prisma.$queryRaw<{ attempts: number }[]>`
    UPDATE inbound_emails SET attempts = attempts + 1, last_error = ${error.slice(0, 2000)}
    WHERE id = ${inboundId} AND processed_at IS NULL RETURNING attempts`;
  if (rows[0]?.attempts === INBOUND_MAX_ATTEMPTS) {
    await recordJobFailure(prisma, { queue: 'inbound', jobName: 'process', jobKey: `inbound-${inboundId}`, payload: { inboundId }, error, attempts: INBOUND_MAX_ATTEMPTS });
  }
}
