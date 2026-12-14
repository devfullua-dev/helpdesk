import { subjectWithRef } from '@helpdesk/shared';
import { Ctx, Tx } from '../db';
import { uuid } from '../crypto';
import { rules } from '../rules';

/**
 * Outgoing Message-IDs encode the ticket: `<hd.t123.<uuid>@support.local>`. A customer reply carries
 * it in In-Reply-To/References, so threading works even for tickets imported without a thread table
 * (the seed) — the thread table only stores *inbound* Message-IDs.
 */
export function outgoingMessageId(ticketId: number | null): string {
  return `<hd.t${ticketId ?? 0}.${uuid()}@${rules.supportDomain()}>`;
}

export function ticketIdFromMessageId(messageId: string): number | null {
  const domain = rules.supportDomain().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`^<?hd\\.t(\\d+)\\.[0-9a-f-]+@${domain}>?$`, 'i').exec(messageId.trim());
  if (!m) return null;
  const id = Number(m[1]);
  return id > 0 ? id : null;
}

export interface QueueEmailInput {
  ticketId: number | null;
  kind: 'ack' | 'reply' | 'survey' | 'escalation' | 'followup';
  to: string;
  subject: string;
  body: string;
  /** agent reply this mail delivers — UNIQUE, so a reply can never produce two mails */
  messageId?: number;
  threadTicketId?: number;
}

/** Threading headers for a mail in the ticket's conversation. */
async function threadHeaders(tx: Tx, ticketId: number): Promise<{ inReplyTo: string | null; references: string[] }> {
  const rows = await tx.$queryRaw<{ mid: string; inbound: boolean }[]>`
    SELECT mid, inbound FROM (
      (SELECT message_id AS mid, received_at AS at, true AS inbound, id FROM inbound_emails
         WHERE ticket_id = ${ticketId} AND message_id IS NOT NULL ORDER BY id DESC LIMIT 5)
      UNION ALL
      (SELECT smtp_message_id AS mid, created_at AS at, false AS inbound, id FROM outbound_emails
         WHERE ticket_id = ${ticketId} ORDER BY id DESC LIMIT 5)
    ) x ORDER BY at ASC, inbound DESC, id ASC`;
  const refs = rows.map((r) => r.mid);
  // answer the customer's latest mail; our own earlier mails still thread through References
  const lastInbound = [...rows].reverse().find((r) => r.inbound)?.mid ?? null;
  return { inReplyTo: lastInbound ?? refs.at(-1) ?? null, references: refs.slice(-10) };
}

/** Adds a mail to the outbox (same transaction as the change that causes it). */
export async function queueEmail(ctx: Ctx, input: QueueEmailInput): Promise<number> {
  const thread = input.ticketId ? await threadHeaders(ctx.tx, input.ticketId) : { inReplyTo: null, references: [] };
  const row = await ctx.tx.outboundEmail.create({
    data: {
      ticketId: input.ticketId,
      messageId: input.messageId ?? null,
      kind: input.kind,
      toAddress: input.to,
      subject: input.ticketId ? subjectWithRef(input.subject, input.ticketId) : input.subject,
      textBody: input.body,
      inReplyTo: thread.inReplyTo,
      references: thread.references,
      smtpMessageId: outgoingMessageId(input.ticketId),
      nextAttemptAt: ctx.now,
      createdAt: ctx.now,
    },
  });
  ctx.effects.outbound.push(row.id);
  return row.id;
}
