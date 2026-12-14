import { Prisma } from '@prisma/client';
import { Ctx } from './db';
import { EventRecord, NotificationRecord } from './effects';

export type ActorKind = 'agent' | 'lead' | 'admin' | 'customer' | 'system';

export interface Actor {
  kind: ActorKind;
  userId: number | null;
}

export const SYSTEM: Actor = { kind: 'system', userId: null };

/**
 * Appends a row to the ticket history (also the realtime log). Written in the caller's transaction
 * under the ticket lock, so the order of ids is the true order of changes.
 */
export async function recordEvent(
  ctx: Ctx,
  ticket: { id: number; teamId: number },
  type: string,
  actor: Actor,
  data: Record<string, unknown> = {},
  isPublic = false,
): Promise<EventRecord> {
  const row = await ctx.tx.ticketEvent.create({
    data: {
      ticketId: ticket.id,
      teamId: ticket.teamId,
      type,
      actorUserId: actor.userId,
      actorKind: actor.kind,
      public: isPublic,
      data: data as Prisma.InputJsonObject,
      createdAt: ctx.now,
    },
  });
  const rec: EventRecord = { ...row, data: row.data as Record<string, unknown> };
  ctx.effects.events.push(rec);
  return rec;
}

export async function notify(
  ctx: Ctx,
  userId: number,
  type: string,
  ticketId: number | null,
  data: Record<string, unknown> = {},
): Promise<NotificationRecord> {
  const row = await ctx.tx.notification.create({
    data: { userId, type, ticketId, data: data as Prisma.InputJsonObject, createdAt: ctx.now },
  });
  const rec: NotificationRecord = { ...row, data: row.data as Record<string, unknown> };
  ctx.effects.notifications.push(rec);
  return rec;
}
