import { PrismaClient } from '@prisma/client';
import { Ctx, inTx } from './db';
import { Effects } from './effects';
import { SYSTEM } from './events';
import { applyStatus, lockTicket, slaTick } from './tickets/core';

/**
 * Database-driven "what is due now" queries. BullMQ timers are only an accelerator: these queries
 * find everything that should have happened (after downtime, kill -9 or FLUSHALL) and each handler
 * is idempotent under the ticket lock, so running them from several workers is safe.
 */

export async function dueSlaTickets(prisma: PrismaClient, limit = 500): Promise<number[]> {
  const rows = await prisma.$queryRaw<{ id: number }[]>`
    SELECT id FROM tickets WHERE sla_next_event_at <= app_now() ORDER BY sla_next_event_at LIMIT ${limit}`;
  return rows.map((r) => r.id);
}

/** Fires due SLA warnings/breaches of one ticket (exactly once each). */
export async function runSlaTick(prisma: PrismaClient, ticketId: number): Promise<Effects> {
  const { effects } = await inTx(prisma, async (ctx) => {
    const t = await lockTicket(ctx, ticketId);
    await slaTick(ctx, t);
  });
  return effects;
}

export async function dueAutocloses(prisma: PrismaClient, limit = 500): Promise<number[]> {
  const rows = await prisma.$queryRaw<{ id: number }[]>`
    SELECT id FROM tickets WHERE status = 'resolved' AND autoclose_at <= app_now() ORDER BY autoclose_at LIMIT ${limit}`;
  return rows.map((r) => r.id);
}

/** Resolved → closed after the quiet period; a customer reply in between cleared autoclose_at. */
export async function autocloseTicket(ctx: Ctx, ticketId: number): Promise<boolean> {
  const t = await lockTicket(ctx, ticketId);
  if (t.status !== 'resolved' || !t.autocloseAt || t.autocloseAt > ctx.now) return false;
  await applyStatus(ctx, t, 'closed', SYSTEM, { reason: 'auto_close' });
  return true;
}

/** Teams with queued tickets (assignment sweeper: a lost "assign" job is retried from here). */
export async function teamsWithQueue(prisma: PrismaClient): Promise<number[]> {
  const rows = await prisma.$queryRaw<{ team_id: number }[]>`
    SELECT DISTINCT team_id FROM tickets
    WHERE assignee_id IS NULL AND merged_into_id IS NULL AND status IN ('new', 'open', 'waiting_customer', 'on_hold')`;
  return rows.map((r) => r.team_id);
}
