import { Team, Ticket, TicketStatus } from '@prisma/client';
import {
  Actor as SharedActor,
  canTransition,
  computeSla,
  isActiveStatus,
  TeamCalendar,
  TimeRange,
  formatTicketRef,
} from '@helpdesk/shared';
import { newToken } from '../crypto';
import { Ctx } from '../db';
import { AppError, notFound } from '../errors';
import { Actor, notify, recordEvent } from '../events';
import { queueEmail } from '../mail/outbound';
import { rules } from '../rules';

export function teamCalendar(team: Pick<Team, 'timezone' | 'weekly' | 'holidays' | 'dayLengthMinutes'>): TeamCalendar {
  return {
    timezone: team.timezone,
    weekly: team.weekly as unknown as TimeRange[][],
    holidays: team.holidays,
    dayLengthMinutes: team.dayLengthMinutes ?? undefined,
  };
}

/** Row lock on the ticket for the rest of the transaction; returns the fresh row. */
export async function lockTicket(ctx: Ctx, id: number): Promise<Ticket> {
  const rows = await ctx.tx.$queryRaw<{ id: number }[]>`SELECT id FROM tickets WHERE id = ${id} FOR UPDATE`;
  if (rows.length === 0) throw notFound('Тікет');
  return ctx.tx.ticket.findUniqueOrThrow({ where: { id } });
}

/** Locks several tickets in id order (merge) — a fixed order means no deadlock between A→B and B→A. */
export async function lockTickets(ctx: Ctx, ids: number[]): Promise<Map<number, Ticket>> {
  const sorted = [...new Set(ids)].sort((a, b) => a - b);
  const out = new Map<number, Ticket>();
  for (const id of sorted) out.set(id, await lockTicket(ctx, id));
  return out;
}

function minDate(...dates: (Date | null | undefined | false)[]): Date | null {
  let best: Date | null = null;
  for (const d of dates) if (d && (!best || d < best)) best = d;
  return best;
}

/** Nearest pending deadline (queue order) and nearest pending warn/breach instant (sweeper). */
export function nextInstants(t: Ticket): { slaNextDueAt: Date | null; slaNextEventAt: Date | null } {
  const active = isActiveStatus(t.status);
  const frPending = active && !t.firstResponseAt;
  const resPending = active;
  return {
    slaNextDueAt: minDate(frPending && t.frDueAt, resPending && t.resDueAt),
    slaNextEventAt: minDate(
      frPending && !t.frWarnedAt && t.frWarnAt,
      frPending && !t.frBreachedAt && t.frDueAt,
      resPending && !t.resWarnedAt && t.resWarnAt,
      resPending && !t.resBreachedAt && t.resDueAt,
    ),
  };
}

/**
 * Recomputes both SLA clocks from created_at with the ticket's *current* priority, team calendar and
 * pause history. `rearm`: after a priority/team change, a warning/breach whose new instant lies in the
 * future may fire again (the old one was about different rules).
 */
export async function recomputeSla(ctx: Ctx, ticket: Ticket, rearm = false): Promise<Ticket> {
  const team = await ctx.tx.team.findUniqueOrThrow({ where: { id: ticket.teamId } });
  const pauses = await ctx.tx.slaPause.findMany({ where: { ticketId: ticket.id }, orderBy: { startedAt: 'asc' } });
  const sla = computeSla({
    createdAt: ticket.createdAt.getTime(),
    priority: ticket.priority,
    calendar: teamCalendar(team),
    pauses: pauses.map((p) => ({ start: p.startedAt.getTime(), end: p.endedAt?.getTime() ?? null })),
    warnRatio: rules.warnRatio(),
  });
  const d = (ms: number | null) => (ms === null ? null : new Date(ms));
  const next: Ticket = {
    ...ticket,
    frDueAt: d(sla.firstResponse.dueAt),
    frWarnAt: d(sla.firstResponse.warnAt),
    resDueAt: d(sla.resolution.dueAt),
    resWarnAt: d(sla.resolution.warnAt),
  };
  if (rearm) {
    const now = ctx.now;
    if (next.frWarnAt && next.frWarnAt > now) next.frWarnedAt = null;
    if (next.frDueAt && next.frDueAt > now && !next.firstResponseAt) {
      next.frBreachedAt = null;
      next.frMet = null;
    }
    if (next.resWarnAt && next.resWarnAt > now) next.resWarnedAt = null;
    if (next.resDueAt && next.resDueAt > now && !next.resolvedAt) {
      next.resBreachedAt = null;
      next.resMet = null;
    }
  }
  Object.assign(next, nextInstants(next));
  const updated = await ctx.tx.ticket.update({
    where: { id: ticket.id },
    data: {
      frDueAt: next.frDueAt,
      frWarnAt: next.frWarnAt,
      frWarnedAt: next.frWarnedAt,
      frBreachedAt: next.frBreachedAt,
      frMet: next.frMet,
      resDueAt: next.resDueAt,
      resWarnAt: next.resWarnAt,
      resWarnedAt: next.resWarnedAt,
      resBreachedAt: next.resBreachedAt,
      resMet: next.resMet,
      slaNextDueAt: next.slaNextDueAt,
      slaNextEventAt: next.slaNextEventAt,
    },
  });
  if (updated.slaNextEventAt) ctx.effects.slaTimers.push({ ticketId: updated.id, at: updated.slaNextEventAt });
  return updated;
}

async function teamLeads(ctx: Ctx, teamId: number): Promise<{ id: number; email: string }[]> {
  return ctx.tx.$queryRaw<{ id: number; email: string }[]>`
    SELECT u.id, u.email FROM users u JOIN team_members m ON m.user_id = u.id
    WHERE m.team_id = ${teamId} AND u.role = 'lead' AND u.disabled_at IS NULL ORDER BY u.id`;
}

/**
 * Fires every SLA warning/breach of a *locked* ticket whose instant has passed and which has not
 * fired yet. Idempotent: the fired_at columns are set in the same transaction, under the row lock,
 * so concurrent sweepers, BullMQ timers and a worker catching up after downtime fire each exactly once.
 */
export async function slaTick(ctx: Ctx, ticket: Ticket): Promise<Ticket> {
  const now = ctx.now;
  const active = isActiveStatus(ticket.status);
  if (!active) {
    if (ticket.slaNextEventAt) {
      return ctx.tx.ticket.update({ where: { id: ticket.id }, data: { slaNextEventAt: null, slaNextDueAt: null } });
    }
    return ticket;
  }
  const t = { ...ticket };
  const frPending = !t.firstResponseAt;
  type Firing = { clock: 'first_response' | 'resolution'; kind: 'warning' | 'breach'; at: Date };
  const due: Firing[] = [];
  if (frPending && !t.frWarnedAt && t.frWarnAt && t.frWarnAt <= now) due.push({ clock: 'first_response', kind: 'warning', at: t.frWarnAt });
  if (frPending && !t.frBreachedAt && t.frDueAt && t.frDueAt <= now) due.push({ clock: 'first_response', kind: 'breach', at: t.frDueAt });
  if (!t.resWarnedAt && t.resWarnAt && t.resWarnAt <= now) due.push({ clock: 'resolution', kind: 'warning', at: t.resWarnAt });
  if (!t.resBreachedAt && t.resDueAt && t.resDueAt <= now) due.push({ clock: 'resolution', kind: 'breach', at: t.resDueAt });
  due.sort((a, b) => a.at.getTime() - b.at.getTime());

  for (const f of due) {
    const late = now.getTime() - f.at.getTime() > rules.lateAfterMs();
    const data = { clock: f.clock, dueAt: f.at.toISOString(), late };
    const ref = formatTicketRef(t.id);
    if (f.kind === 'warning') {
      if (f.clock === 'first_response') t.frWarnedAt = now;
      else t.resWarnedAt = now;
      await recordEvent(ctx, t, 'sla_warning', { kind: 'system', userId: null }, data);
      const targets = t.assigneeId ? [t.assigneeId] : (await teamLeads(ctx, t.teamId)).map((l) => l.id);
      for (const userId of targets) await notify(ctx, userId, 'sla_warning', t.id, { ...data, ref, subject: t.subject });
    } else {
      if (f.clock === 'first_response') {
        t.frBreachedAt = now;
        t.frMet = false;
      } else {
        t.resBreachedAt = now;
        t.resMet = false;
      }
      await recordEvent(ctx, t, 'sla_breached', { kind: 'system', userId: null }, data);
      for (const lead of await teamLeads(ctx, t.teamId)) {
        await notify(ctx, lead.id, 'sla_breached', t.id, { ...data, ref, subject: t.subject });
        await queueEmail(ctx, {
          ticketId: null,
          kind: 'escalation',
          to: lead.email,
          subject: `[SLA] Прострочено ${f.clock === 'first_response' ? 'першу відповідь' : 'рішення'}: ${ref} ${t.subject}`,
          body: `Тікет ${ref} прострочив ${f.clock === 'first_response' ? 'строк першої відповіді' : 'строк рішення'} (${f.at.toISOString()}).\n${rules.publicUrl()}/tickets/${t.id}`,
        });
      }
    }
  }
  Object.assign(t, nextInstants(t));
  const updated = await ctx.tx.ticket.update({
    where: { id: t.id },
    data: {
      frWarnedAt: t.frWarnedAt,
      frBreachedAt: t.frBreachedAt,
      frMet: t.frMet,
      resWarnedAt: t.resWarnedAt,
      resBreachedAt: t.resBreachedAt,
      resMet: t.resMet,
      slaNextDueAt: t.slaNextDueAt,
      slaNextEventAt: t.slaNextEventAt,
    },
  });
  if (updated.slaNextEventAt) ctx.effects.slaTimers.push({ ticketId: updated.id, at: updated.slaNextEventAt });
  return updated;
}

/** Statuses during which the resolution clock stands still. */
const PAUSED: TicketStatus[] = ['waiting_customer', 'resolved'];

function actorForTransition(actor: Actor): SharedActor {
  return actor.kind;
}

/**
 * Agent at capacity → a returning ticket goes to the team queue instead (the CHECK on open_count
 * would reject the update otherwise). Call with the ticket locked before it becomes active again.
 */
async function keepOrQueue(ctx: Ctx, ticket: Ticket): Promise<{ assigneeId: number | null; queuedAt: Date | null }> {
  if (!ticket.assigneeId) return { assigneeId: null, queuedAt: ticket.queuedAt ?? ctx.now };
  const [agent] = await ctx.tx.$queryRaw<{ free: boolean }[]>`
    SELECT (open_count < max_open_tickets AND disabled_at IS NULL) AS free FROM users WHERE id = ${ticket.assigneeId} FOR UPDATE`;
  if (agent?.free) return { assigneeId: ticket.assigneeId, queuedAt: ticket.queuedAt };
  return { assigneeId: null, queuedAt: ctx.now };
}

export interface StatusOptions {
  /** skip the transition table (merge closes duplicates, follow-up logic) */
  force?: boolean;
  reason?: string;
  /** false: closing without a satisfaction survey (merged duplicates) */
  survey?: boolean;
}

/**
 * The single place where a ticket changes status. Handles the transition table, SLA pauses,
 * resolution/closing timestamps, the auto-close instant, surveys, the agent's load (through the
 * trigger) and the history row. The ticket must be locked by the caller.
 */
export async function applyStatus(ctx: Ctx, ticket: Ticket, to: TicketStatus, actor: Actor, opts: StatusOptions = {}): Promise<Ticket> {
  const from = ticket.status;
  if (from === to) return ticket;
  if (!opts.force && !canTransition(from, to, actorForTransition(actor))) {
    throw new AppError('INVALID_TRANSITION', 409, `Перехід ${from} → ${to} недоступний`, { from, to });
  }
  // fire anything already due under the old status first (a ticket resolved after its deadline is a breach)
  let t = await slaTick(ctx, ticket);
  const now = ctx.now;

  const wasPaused = PAUSED.includes(from);
  const willPause = PAUSED.includes(to) && to !== 'closed';
  if (!wasPaused && willPause) {
    await ctx.tx.slaPause.create({ data: { ticketId: t.id, startedAt: now } });
  } else if (wasPaused && !willPause) {
    await ctx.tx.slaPause.updateMany({ where: { ticketId: t.id, endedAt: null }, data: { endedAt: now } });
  }

  const data: Partial<Ticket> = { status: to, updatedAt: now, version: t.version + 1 };
  data.slaPausedAt = willPause ? (wasPaused ? t.slaPausedAt : now) : null;

  if (to === 'resolved') {
    data.resolvedAt = now;
    data.resMet = t.resBreachedAt === null;
    if (!t.firstResponseAt) data.frMet = t.frBreachedAt === null;
    data.autocloseAt = new Date(now.getTime() + rules.autocloseAfterMs());
    ctx.effects.autocloses.push({ ticketId: t.id, at: data.autocloseAt });
  }
  if (to === 'closed') {
    data.closedAt = now;
    data.autocloseAt = null;
    if (t.resMet === null) data.resMet = t.resBreachedAt === null;
  }
  if (from === 'resolved' && isActiveStatus(to)) {
    // reopened: the resolution clock runs again (the resolved period was a pause)
    data.resolvedAt = null;
    data.resMet = null;
    data.autocloseAt = null;
    const keep = await keepOrQueue(ctx, t);
    data.assigneeId = keep.assigneeId;
    data.queuedAt = keep.queuedAt;
    if (!keep.assigneeId) ctx.effects.assignTeams.add(t.teamId);
  }
  if (!isActiveStatus(to) && isActiveStatus(from)) {
    // a slot is free: the team queue may move
    ctx.effects.assignTeams.add(t.teamId);
  }

  t = await ctx.tx.ticket.update({ where: { id: t.id }, data });
  if (t.assigneeId) ctx.effects.users.add(t.assigneeId);
  if (ticket.assigneeId) ctx.effects.users.add(ticket.assigneeId);
  await recordEvent(ctx, t, 'status_changed', actor, { from, to, ...(opts.reason ? { reason: opts.reason } : {}) }, true);
  t = await recomputeSla(ctx, t);

  if (to === 'closed' && !t.mergedIntoId && opts.survey !== false) await createSurvey(ctx, t);
  return t;
}

/** One survey per ticket (UNIQUE ticket_id): re-closing a reopened ticket does not send another. */
async function createSurvey(ctx: Ctx, ticket: Ticket): Promise<void> {
  const token = newToken();
  const expiresAt = new Date(ctx.now.getTime() + rules.surveyTtlMs());
  const inserted = await ctx.tx.$queryRaw<{ id: number }[]>`
    INSERT INTO surveys (ticket_id, token_hash, created_at, expires_at)
    VALUES (${ticket.id}, ${token.hash}, ${ctx.now}, ${expiresAt})
    ON CONFLICT (ticket_id) DO NOTHING RETURNING id`;
  if (inserted.length === 0) return;
  const customer = await ctx.tx.customer.findUniqueOrThrow({ where: { id: ticket.customerId } });
  await queueEmail(ctx, {
    ticketId: ticket.id,
    kind: 'survey',
    to: customer.email,
    subject: `Оцініть відповідь: ${ticket.subject}`,
    body:
      `Ваше звернення ${formatTicketRef(ticket.id)} закрито.\n` +
      `Оцініть, будь ласка, відповідь (1–5): ${rules.publicUrl()}/survey/${token.raw}\n` +
      `Посилання дійсне ${Math.round(rules.surveyTtlMs() / 86_400_000)} днів, оцінку можна змінити.`,
  });
  await recordEvent(ctx, ticket, 'survey_sent', { kind: 'system', userId: null }, {});
}
