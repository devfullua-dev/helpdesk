import { PrismaClient, Ticket } from '@prisma/client';
import { isActiveStatus } from '@helpdesk/shared';
import { Ctx, inTx } from './db';
import { Effects, mergeEffects, newEffects } from './effects';
import { AppError, notFound } from './errors';
import { Actor, recordEvent } from './events';
import { rules } from './rules';
import { lockTicket } from './tickets/core';

/**
 * Assignment.
 *
 * Who: an on-shift member of the ticket's team who speaks the ticket's language and has a free slot;
 * fewest active tickets first, then the one who waited longest for a new ticket.
 *
 * Why the limit holds:
 *  1. `users.open_count` is maintained by a trigger on `tickets` and capped by
 *     `CHECK (open_count <= max_open_tickets)` — any path that would overfill an agent fails.
 *  2. Auto-assignment for a team runs under `pg_advisory_xact_lock(team)`; candidate agents are
 *     locked `FOR UPDATE` (in id order) and the choice is made on their locked counters, so two
 *     api/worker processes cannot both give the last slot away, and the spread stays within one.
 *  3. Manual paths ("take", transfer) lock the ticket, then the agent row, and check the counter.
 * Lock order is always: team advisory lock → tickets → users, so there are no lock cycles.
 */

const ASSIGN_LOCK_NS = 7001;
const BATCH = 100;

interface Candidate {
  id: number;
  open_count: number;
  max_open_tickets: number;
  languages: string[];
  last_assigned_at: Date | null;
}

function better(a: Candidate, b: Candidate): boolean {
  if (a.open_count !== b.open_count) return a.open_count < b.open_count;
  const at = a.last_assigned_at?.getTime() ?? -Infinity;
  const bt = b.last_assigned_at?.getTime() ?? -Infinity;
  if (at !== bt) return at < bt;
  return a.id < b.id;
}

/** One batch of the team queue. Returns how many tickets were assigned and whether more may follow. */
async function assignBatch(ctx: Ctx, teamId: number): Promise<{ assigned: number; more: boolean }> {
  await ctx.tx.$executeRaw`SELECT pg_advisory_xact_lock(${ASSIGN_LOCK_NS}::int, ${teamId}::int)`;
  // Only tickets someone on shift with a free slot can take: otherwise a head of the queue in a
  // language nobody speaks right now would hide assignable tickets behind it. Read without locks
  // (the advisory lock serialises auto-assignment; the counters are re-checked on the locked rows).
  const [{ langs } = { langs: [] }] = await ctx.tx.$queryRaw<{ langs: string[] }[]>`
    SELECT coalesce(array_agg(DISTINCT l), '{}') AS langs
    FROM users u JOIN team_members m ON m.user_id = u.id AND m.team_id = ${teamId}, unnest(u.languages) AS l
    WHERE u.on_shift AND u.disabled_at IS NULL AND u.open_count < u.max_open_tickets`;
  if (langs.length === 0) return { assigned: 0, more: false };
  const tickets = await ctx.tx.$queryRaw<{ id: number; language: string }[]>`
    SELECT id, language FROM tickets
    WHERE team_id = ${teamId} AND assignee_id IS NULL AND merged_into_id IS NULL
      AND status IN ('new', 'open', 'waiting_customer', 'on_hold')
      AND language = ANY(${langs}::text[])
    ORDER BY priority, queued_at NULLS FIRST, id
    LIMIT ${BATCH}
    FOR UPDATE SKIP LOCKED`;
  if (tickets.length === 0) return { assigned: 0, more: false };
  const agents = await ctx.tx.$queryRaw<Candidate[]>`
    SELECT u.id, u.open_count, u.max_open_tickets, u.languages, u.last_assigned_at
    FROM users u JOIN team_members m ON m.user_id = u.id AND m.team_id = ${teamId}
    WHERE u.on_shift AND u.disabled_at IS NULL AND u.open_count < u.max_open_tickets
    ORDER BY u.id
    FOR UPDATE OF u`;
  let assigned = 0;
  // strictly increasing stamps, also across transactions within the same millisecond (or a frozen test clock)
  let stamp = Math.max(ctx.now.getTime(), ...agents.map((a) => (a.last_assigned_at?.getTime() ?? 0) + 1));
  for (const t of tickets) {
    let best: Candidate | null = null;
    for (const a of agents) {
      if (a.open_count >= a.max_open_tickets || !a.languages.includes(t.language)) continue;
      if (!best || better(a, best)) best = a;
    }
    if (!best) continue; // nobody speaks this language right now: the ticket waits in the queue
    const updated = await ctx.tx.ticket.updateMany({
      where: { id: t.id, assigneeId: null },
      data: { assigneeId: best.id, assignedAt: ctx.now, queuedAt: null, updatedAt: ctx.now, version: { increment: 1 } },
    });
    if (updated.count === 0) continue;
    best.open_count += 1;
    best.last_assigned_at = new Date(stamp++);
    await ctx.tx.$executeRaw`UPDATE users SET last_assigned_at = ${best.last_assigned_at} WHERE id = ${best.id}`;
    const ticket = await ctx.tx.ticket.findUniqueOrThrow({ where: { id: t.id } });
    await recordEvent(ctx, ticket, 'assigned', { kind: 'system', userId: null }, { to: best.id, by: 'auto' });
    ctx.effects.users.add(best.id);
    assigned++;
  }
  const anyFree = agents.some((a) => a.open_count < a.max_open_tickets);
  return { assigned, more: tickets.length === BATCH && assigned > 0 && anyFree };
}

/** Drains the team queue as far as free slots allow. Safe to call from any number of processes. */
export async function assignQueued(prisma: PrismaClient, teamId: number): Promise<{ assigned: number; effects: Effects }> {
  const all = newEffects();
  let total = 0;
  for (;;) {
    const { value, effects } = await inTx(prisma, (ctx) => assignBatch(ctx, teamId));
    mergeEffects(all, effects);
    total += value.assigned;
    if (!value.more) break;
  }
  return { assigned: total, effects: all };
}

async function lockAgent(ctx: Ctx, userId: number): Promise<{ id: number; open_count: number; max_open_tickets: number; on_shift: boolean; disabled: boolean }> {
  const [row] = await ctx.tx.$queryRaw<{ id: number; open_count: number; max_open_tickets: number; on_shift: boolean; disabled: boolean }[]>`
    SELECT id, open_count, max_open_tickets, on_shift, disabled_at IS NOT NULL AS disabled FROM users WHERE id = ${userId} FOR UPDATE`;
  if (!row || row.disabled) throw notFound('Агента');
  return row;
}

async function assertMember(ctx: Ctx, teamId: number, userId: number): Promise<void> {
  const m = await ctx.tx.teamMember.findUnique({ where: { teamId_userId: { teamId, userId } } });
  if (!m) throw new AppError('AGENT_NOT_IN_TEAM', 409, 'Агент не входить до команди тікета');
}

function assertOpen(t: Ticket): void {
  if (t.mergedIntoId) throw new AppError('TICKET_MERGED', 409, 'Тікет об’єднано з іншим', { mergedIntoId: t.mergedIntoId });
  if (!isActiveStatus(t.status)) throw new AppError('INVALID_TRANSITION', 409, 'Тікет не активний');
}

/** "Take it": only an unassigned ticket; the first of concurrent takers wins, others get ALREADY_ASSIGNED. */
export async function takeTicket(ctx: Ctx, ticketId: number, actor: Actor & { userId: number }): Promise<Ticket> {
  const t = await lockTicket(ctx, ticketId);
  assertOpen(t);
  if (t.assigneeId === actor.userId) return t;
  if (t.assigneeId !== null) {
    throw new AppError('ALREADY_ASSIGNED', 409, 'Тікет уже взяв інший агент', { assigneeId: t.assigneeId });
  }
  await assertMember(ctx, t.teamId, actor.userId);
  const agent = await lockAgent(ctx, actor.userId);
  if (agent.open_count >= agent.max_open_tickets) throw new AppError('AGENT_AT_CAPACITY', 409, 'Досягнуто ліміт одночасних тікетів');
  const updated = await ctx.tx.ticket.update({
    where: { id: t.id },
    data: { assigneeId: actor.userId, assignedAt: ctx.now, queuedAt: null, updatedAt: ctx.now, version: t.version + 1 },
  });
  await recordEvent(ctx, updated, 'assigned', actor, { to: actor.userId, by: 'take' });
  ctx.effects.users.add(actor.userId);
  return updated;
}

/**
 * Hand a ticket to a colleague (agent) or reassign it (lead/admin). Overrides the current owner;
 * the target must be in the ticket's team and have a free slot.
 */
export async function transferTicket(ctx: Ctx, ticketId: number, toUserId: number, actor: Actor): Promise<Ticket> {
  const t = await lockTicket(ctx, ticketId);
  assertOpen(t);
  if (t.assigneeId === toUserId) return t;
  await assertMember(ctx, t.teamId, toUserId);
  const agent = await lockAgent(ctx, toUserId);
  if (agent.open_count >= agent.max_open_tickets) {
    throw new AppError('AGENT_AT_CAPACITY', 409, 'У агента немає вільних місць', { agentId: toUserId });
  }
  const from = t.assigneeId;
  const updated = await ctx.tx.ticket.update({
    where: { id: t.id },
    data: { assigneeId: toUserId, assignedAt: ctx.now, queuedAt: null, updatedAt: ctx.now, version: t.version + 1 },
  });
  await recordEvent(ctx, updated, 'assigned', actor, { from, to: toUserId, by: 'transfer' });
  ctx.effects.users.add(toUserId);
  if (from) {
    ctx.effects.users.add(from);
    ctx.effects.assignTeams.add(t.teamId);
  }
  return updated;
}

/** Back to the team queue (lead action, or the shift-end rule). */
export async function unassignTicket(ctx: Ctx, ticket: Ticket, actor: Actor, reason: string): Promise<Ticket> {
  if (!ticket.assigneeId) return ticket;
  const from = ticket.assigneeId;
  const updated = await ctx.tx.ticket.update({
    where: { id: ticket.id },
    data: { assigneeId: null, assignedAt: null, queuedAt: ctx.now, updatedAt: ctx.now, version: ticket.version + 1 },
  });
  await recordEvent(ctx, updated, 'unassigned', actor, { from, reason });
  ctx.effects.users.add(from);
  ctx.effects.assignTeams.add(ticket.teamId);
  return updated;
}

/**
 * Shift on/off. Going off returns to the team queue every active ticket the agent has not answered
 * the customer in within the last hour (`last_agent_reply_at`); answered ones stay with them.
 *
 * Two transactions: first the flag (from then on auto-assignment skips the agent), then the tickets,
 * each locked before the user row like everywhere else (ticket → user), so no lock cycles.
 */
export async function setShift(
  prisma: PrismaClient,
  userId: number,
  onShift: boolean,
  actor: Actor,
): Promise<{ returned: number[]; effects: Effects }> {
  const flag = await inTx(prisma, async (ctx) => {
    const res = await ctx.tx.user.updateMany({
      where: { id: userId, disabledAt: null, onShift: !onShift },
      data: { onShift, shiftChangedAt: ctx.now },
    });
    if (res.count === 0) {
      const exists = await ctx.tx.user.findUnique({ where: { id: userId } });
      if (!exists || exists.disabledAt) throw notFound('Агента');
      return { changed: false, teams: [] as number[] };
    }
    ctx.effects.users.add(userId);
    const teams = (await ctx.tx.teamMember.findMany({ where: { userId } })).map((m) => m.teamId);
    if (onShift) teams.forEach((t) => ctx.effects.assignTeams.add(t));
    return { changed: true, teams };
  });
  if (onShift || !flag.value.changed) return { returned: [], effects: flag.effects };

  const sweep = await inTx(prisma, async (ctx) => {
    const keepSince = new Date(ctx.now.getTime() - rules.shiftKeepWindowMs());
    const candidates = await ctx.tx.$queryRaw<{ id: number }[]>`
      SELECT id FROM tickets
      WHERE assignee_id = ${userId} AND status IN ('new', 'open', 'waiting_customer', 'on_hold')
        AND (last_agent_reply_at IS NULL OR last_agent_reply_at < ${keepSince})
      ORDER BY id`;
    const returned: number[] = [];
    for (const { id } of candidates) {
      const t = await lockTicket(ctx, id);
      if (t.assigneeId !== userId || !isActiveStatus(t.status)) continue;
      if (t.lastAgentReplyAt && t.lastAgentReplyAt >= keepSince) continue;
      await unassignTicket(ctx, t, actor, 'shift_ended');
      returned.push(id);
    }
    return returned;
  });
  return { returned: sweep.value, effects: mergeEffects(flag.effects, sweep.effects) };
}
