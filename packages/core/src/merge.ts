import { Ticket } from '@prisma/client';
import { Ctx } from './db';
import { AppError } from './errors';
import { Actor, recordEvent } from './events';
import { applyStatus, lockTickets, recomputeSla } from './tickets/core';

/**
 * Merge a duplicate (`sourceId`) into the main ticket (`targetId`).
 *
 * - Both rows are locked in id order: concurrent A→B and B→A serialise; the second one sees that
 *   its source or target is already merged and fails with MERGE_NOT_ALLOWED (no cycle can form;
 *   a deferred constraint trigger also rejects a merge into a non-root ticket).
 * - Messages move to the target (original_ticket_id keeps their origin), nothing is copied or lost.
 * - Inbound thread ids move too, and outgoing Message-IDs of the duplicate resolve through
 *   merged_into_id, so a customer answering the old thread lands in the main ticket.
 * - The duplicate is closed, unassigned and its magic links revoked. The main ticket's SLA is kept.
 * - Earlier duplicates of the source are re-pointed to the target: chains have depth 1.
 */
export async function mergeTickets(ctx: Ctx, sourceId: number, targetId: number, actor: Actor): Promise<{ source: Ticket; target: Ticket }> {
  if (sourceId === targetId) throw new AppError('MERGE_NOT_ALLOWED', 409, 'Не можна об’єднати тікет із самим собою');
  const locked = await lockTickets(ctx, [sourceId, targetId]);
  let source = locked.get(sourceId)!;
  let target = locked.get(targetId)!;
  if (source.mergedIntoId) {
    throw new AppError('MERGE_NOT_ALLOWED', 409, 'Цей тікет уже об’єднано з іншим', { mergedIntoId: source.mergedIntoId });
  }
  if (target.mergedIntoId) {
    throw new AppError('MERGE_NOT_ALLOWED', 409, 'Основний тікет сам об’єднаний з іншим', { mergedIntoId: target.mergedIntoId });
  }
  if (source.customerId !== target.customerId) {
    throw new AppError('MERGE_NOT_ALLOWED', 409, 'Об’єднувати можна лише тікети одного клієнта');
  }
  if (target.status === 'closed') throw new AppError('MERGE_NOT_ALLOWED', 409, 'Основний тікет закритий');

  const moved = await ctx.tx.message.updateMany({ where: { ticketId: source.id }, data: { ticketId: target.id } });
  await ctx.tx.emailThread.updateMany({ where: { ticketId: source.id }, data: { ticketId: target.id } });
  await ctx.tx.ticket.updateMany({ where: { mergedIntoId: source.id }, data: { mergedIntoId: target.id } });
  await ctx.tx.accessToken.updateMany({ where: { ticketId: source.id, revokedAt: null }, data: { revokedAt: ctx.now } });
  // replies still in their undo window moved with the messages and keep their release timers
  await ctx.tx.slaPause.updateMany({ where: { ticketId: source.id, endedAt: null }, data: { endedAt: ctx.now } });

  if (source.status !== 'closed') {
    // unassign first (the CHECK requires a merged ticket to be unassigned), then close as the system
    source = await ctx.tx.ticket.update({ where: { id: source.id }, data: { assigneeId: null } });
    source = await applyStatus(ctx, source, 'closed', actor, { force: true, reason: 'merged', survey: false });
  }
  source = await ctx.tx.ticket.update({
    where: { id: source.id },
    data: { mergedIntoId: target.id, assigneeId: null, slaNextEventAt: null, slaNextDueAt: null, autocloseAt: null, version: source.version + 1 },
  });

  const [last] = await ctx.tx.$queryRaw<{ id: number | null; at: Date | null }[]>`
    SELECT max(id) FILTER (WHERE kind = 'customer' OR delivery_status = 'sent') AS id,
           max(created_at) FILTER (WHERE kind = 'customer') AS at
    FROM messages WHERE ticket_id = ${target.id}`;
  target = await ctx.tx.ticket.update({
    where: { id: target.id },
    data: {
      lastPublicMessageId: last?.id ?? target.lastPublicMessageId,
      lastCustomerMessageAt: last?.at ?? target.lastCustomerMessageAt,
      updatedAt: ctx.now,
      version: target.version + 1,
    },
  });
  target = await recomputeSla(ctx, target);

  await recordEvent(ctx, source, 'merged_into', actor, { targetId: target.id, messages: moved.count }, true);
  await recordEvent(ctx, target, 'merged_from', actor, { sourceId: source.id, messages: moved.count }, true);
  if (target.assigneeId) ctx.effects.users.add(target.assigneeId);
  return { source, target };
}
