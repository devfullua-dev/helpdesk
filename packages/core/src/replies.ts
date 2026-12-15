import { Message, Ticket, TicketStatus } from '@prisma/client';
import { canTransition, isActiveStatus } from '@helpdesk/shared';
import { Ctx } from './db';
import { AppError, forbidden, notFound } from './errors';
import { Actor, recordEvent, SYSTEM } from './events';
import { queueEmail } from './mail/outbound';
import { rules } from './rules';
import { applyStatus, lockTicket, recomputeSla, slaTick } from './tickets/core';

export interface AgentMessageInput {
  ticketId: number;
  kind: 'reply' | 'note';
  body: string;
  lastSeenMessageId: number | null;
  confirm: boolean;
  setStatus?: TicketStatus;
}

/** Customer-visible messages newer than what the agent has seen (customer messages and other replies). */
async function newerPublicMessages(ctx: Ctx, ticketId: number, lastSeen: number | null): Promise<Message[]> {
  return ctx.tx.message.findMany({
    where: {
      ticketId,
      id: { gt: lastSeen ?? 0 },
      OR: [{ kind: 'customer' }, { kind: 'reply', deliveryStatus: { in: ['scheduled', 'sent'] } }],
    },
    orderBy: { id: 'asc' },
    take: 20,
  });
}

/**
 * Agent reply or internal note.
 *
 * Concurrent replies: the ticket row is locked, then we look for customer-visible messages newer
 * than `lastSeenMessageId`. If there are any and the agent has not confirmed, nothing is written and
 * the api answers 409 TICKET_HAS_NEW_MESSAGES with those messages; the agent re-sends with
 * `confirm: true` and the new lastSeen. Two agents racing: the second one, serialised behind the
 * first by the lock, sees the first one's reply and gets the warning.
 *
 * A reply is not sent right away: it is `scheduled` with `send_at = now + 10 s` (undo window) and
 * released by the worker (see releaseReply).
 */
export async function addAgentMessage(ctx: Ctx, input: AgentMessageInput, actor: Actor & { userId: number }): Promise<Message> {
  const t = await lockTicket(ctx, input.ticketId);
  if (t.mergedIntoId) throw new AppError('TICKET_MERGED', 409, 'Тікет об’єднано з іншим', { mergedIntoId: t.mergedIntoId });
  if (input.kind === 'reply') {
    if (t.status === 'closed') throw new AppError('INVALID_TRANSITION', 409, 'Тікет закритий — відповідь неможлива');
    if (input.setStatus && !canTransition(t.status === 'new' ? 'open' : t.status, input.setStatus, actor.kind) && input.setStatus !== t.status) {
      throw new AppError('INVALID_TRANSITION', 409, `Статус ${input.setStatus} недоступний`);
    }
    if (!input.confirm) {
      const newer = await newerPublicMessages(ctx, t.id, input.lastSeenMessageId);
      if (newer.length > 0) {
        throw new AppError('TICKET_HAS_NEW_MESSAGES', 409, 'У тікеті нове повідомлення. Перегляньте його і підтвердіть відправку.', {
          messages: newer.map((m) => ({ id: m.id, kind: m.kind, body: m.body, createdAt: m.createdAt.toISOString(), authorUserId: m.authorUserId })),
          lastMessageId: newer.at(-1)!.id,
        });
      }
    }
  }
  const sendAt = new Date(ctx.now.getTime() + rules.undoSendMs());
  const message = await ctx.tx.message.create({
    data: {
      ticketId: t.id,
      originalTicketId: t.id,
      kind: input.kind,
      authorUserId: actor.userId,
      body: input.body,
      createdAt: ctx.now,
      ...(input.kind === 'reply' ? { deliveryStatus: 'scheduled' as const, sendAt, setStatus: input.setStatus ?? null } : {}),
    },
  });
  await ctx.tx.ticket.update({ where: { id: t.id }, data: { updatedAt: ctx.now, version: t.version + 1 } });
  if (input.kind === 'reply') {
    await recordEvent(ctx, t, 'reply_scheduled', actor, { messageId: message.id, sendAt: sendAt.toISOString() });
    ctx.effects.replyReleases.push({ messageId: message.id, at: sendAt });
  } else {
    await recordEvent(ctx, t, 'note_added', actor, { messageId: message.id });
  }
  return message;
}

/**
 * Undo. Wins only while the reply is still `scheduled` *and* its window is open, decided by one
 * conditional UPDATE under the row lock. releaseReply uses the complementary condition on the same
 * row, so exactly one of them can ever succeed: a reply cancelled at 9.9 s is never sent.
 */
export async function cancelReply(ctx: Ctx, messageId: number, actor: Actor & { userId: number }): Promise<Message> {
  const msg = await ctx.tx.message.findUnique({ where: { id: messageId } });
  if (!msg || msg.kind !== 'reply') throw notFound('Відповідь');
  if (msg.authorUserId !== actor.userId && actor.kind === 'agent') throw forbidden('Скасувати можна лише власну відповідь');
  const rows = await ctx.tx.$queryRaw<{ id: number }[]>`
    UPDATE messages SET delivery_status = 'cancelled'
    WHERE id = ${messageId} AND delivery_status = 'scheduled' AND send_at > ${ctx.now}
    RETURNING id`;
  if (rows.length === 0) {
    const fresh = await ctx.tx.message.findUniqueOrThrow({ where: { id: messageId } });
    if (fresh.deliveryStatus === 'cancelled') return fresh;
    throw new AppError('ALREADY_SENT', 409, 'Відповідь уже відправлено — скасувати неможливо');
  }
  const t = await ctx.tx.ticket.findUniqueOrThrow({ where: { id: msg.ticketId } });
  await recordEvent(ctx, t, 'reply_cancelled', actor, { messageId });
  return ctx.tx.message.findUniqueOrThrow({ where: { id: messageId } });
}

/**
 * The undo window is over: publish the reply and put the mail in the outbox — one transaction, so a
 * reply becomes visible to the customer if and only if its mail is queued (UNIQUE message_id in the
 * outbox: never twice). Idempotent: repeated or concurrent calls after the first do nothing.
 */
export async function releaseReply(ctx: Ctx, messageId: number): Promise<{ released: boolean; ticket?: Ticket }> {
  // Lock order ticket → message, as everywhere else (merge moves messages under the ticket locks):
  // lock the ticket the reply belongs to, then flip the message only if it still belongs there.
  let t: Ticket | null = null;
  for (let attempt = 0; attempt < 3 && !t; attempt++) {
    const current = await ctx.tx.message.findUnique({ where: { id: messageId }, select: { ticketId: true, deliveryStatus: true } });
    if (!current || current.deliveryStatus !== 'scheduled') return { released: false };
    const locked = await lockTicket(ctx, current.ticketId);
    const rows = await ctx.tx.$queryRaw<{ id: number }[]>`
      UPDATE messages SET delivery_status = 'sent', sent_at = ${ctx.now}
      WHERE id = ${messageId} AND ticket_id = ${locked.id} AND delivery_status = 'scheduled' AND send_at <= ${ctx.now}
      RETURNING id`;
    if (rows.length > 0) t = locked;
    else {
      const after = await ctx.tx.message.findUnique({ where: { id: messageId }, select: { ticketId: true } });
      if (!after || after.ticketId === locked.id) return { released: false }; // cancelled, sent or not due
      // moved to the main ticket by a merge in between: try again with that ticket
    }
  }
  if (!t) return { released: false };
  const msg = await ctx.tx.message.findUniqueOrThrow({ where: { id: messageId } });
  const customer = await ctx.tx.customer.findUniqueOrThrow({ where: { id: t.customerId } });

  await queueEmail(ctx, { ticketId: t.id, kind: 'reply', to: customer.email, subject: `Re: ${t.subject}`, body: msg.body, messageId: msg.id });

  const firstResponse = !t.firstResponseAt;
  t = await ctx.tx.ticket.update({
    where: { id: t.id },
    data: {
      lastAgentReplyAt: ctx.now,
      lastPublicMessageId: Math.max(t.lastPublicMessageId ?? 0, msg.id),
      updatedAt: ctx.now,
      version: t.version + 1,
      ...(firstResponse ? { firstResponseAt: ctx.now, frMet: t.frBreachedAt === null && (!t.frDueAt || ctx.now <= t.frDueAt) } : {}),
    },
  });
  const author: Actor = { kind: 'agent', userId: msg.authorUserId };
  await recordEvent(ctx, t, 'reply_sent', author, { messageId: msg.id, firstResponse }, true);

  // status chosen with the reply, else a new ticket becomes open on its first answer
  const target: TicketStatus | null = msg.setStatus ?? (t.status === 'new' ? 'open' : null);
  if (target && target !== t.status && isActiveStatus(t.status)) {
    if (t.status === 'new' && target !== 'open') t = await applyStatus(ctx, t, 'open', SYSTEM, { force: true });
    if (target !== t.status && canTransition(t.status, target, 'agent')) t = await applyStatus(ctx, t, target, author);
  }
  t = await recomputeSla(ctx, t);
  t = await slaTick(ctx, t);
  if (t.assigneeId) ctx.effects.users.add(t.assigneeId);
  return { released: true, ticket: t };
}

/** Replies whose undo window is over but which are still scheduled (sweeper after downtime / FLUSHALL). */
export async function dueReplies(ctx: Ctx, limit = 500): Promise<number[]> {
  const rows = await ctx.tx.$queryRaw<{ id: number }[]>`
    SELECT id FROM messages WHERE delivery_status = 'scheduled' AND send_at <= ${ctx.now} ORDER BY send_at LIMIT ${limit}`;
  return rows.map((r) => r.id);
}
