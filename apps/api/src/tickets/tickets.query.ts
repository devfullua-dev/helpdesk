import { Injectable } from '@nestjs/common';
import { appNow, Prisma } from '@helpdesk/core';
import { allowedTargets, parseTicketQuery, QueueQuery, SearchQuery } from '@helpdesk/shared';
import { AccessService } from '../auth/access.service';
import type { StaffUser } from '../auth/auth.types';
import { NamesService } from '../infra/names.service';
import { PrismaService } from '../infra/prisma.service';
import { presentEvent, presentMessage, presentTicket, summaryInclude } from './present';

/** Read side of tickets for staff: queue, search, detail, history replay. Access is checked here. */
@Injectable()
export class TicketsQuery {
  constructor(private readonly prisma: PrismaService, private readonly access: AccessService, private readonly names: NamesService) {}

  private get db() {
    return this.prisma.client;
  }

  async serverNow(): Promise<string> {
    return (await appNow(this.db)).toISOString();
  }

  /**
   * Queues, all served by partial indexes:
   *   mine        tickets_agent_queue   (assignee, sla_next_due_at)
   *   unassigned  tickets_team_unassigned (team, queued_at)
   *   team        tickets_team_active   (team, sla_next_due_at)
   * Sorted by the nearest SLA deadline (tickets without one last), then id.
   */
  async queue(user: StaffUser, q: QueueQuery) {
    const teams = q.teamId ? [q.teamId] : this.access.visibleTeams(user);
    if (q.teamId) this.access.assertTeam(user, q.teamId);
    const where: Prisma.TicketWhereInput = { mergedIntoId: null };
    if (q.scope === 'mine') {
      where.assigneeId = user.id;
      where.status = q.status ?? { in: ['new', 'open', 'waiting_customer', 'on_hold'] };
    } else {
      where.teamId = teams ? { in: teams } : undefined;
      where.status = q.status ?? { in: ['new', 'open', 'waiting_customer', 'on_hold'] };
      if (q.scope === 'unassigned') where.assigneeId = null;
    }
    const rows = await this.db.ticket.findMany({
      where,
      include: summaryInclude,
      orderBy: q.scope === 'unassigned' ? [{ queuedAt: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }] : [{ slaNextDueAt: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }],
      take: q.limit,
    });
    return { items: rows.map(presentTicket), serverNow: await this.serverNow() };
  }

  /**
   * Search by ticket number (HD-000123 / 123), customer e-mail or name (trigram), subject and the
   * text of the correspondence (full-text, GIN). Candidates from each source are capped, then
   * filtered by the teams the user may see and ordered by recency.
   */
  async search(user: StaffUser, q: SearchQuery) {
    const teams = this.access.visibleTeams(user);
    const number = parseTicketQuery(q.q);
    const like = `%${q.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const words = q.q.length >= 2 ? q.q : '';
    // A bare ticket number is not text: skip the full-text and customer branches.
    const textual = number === null || !/^\s*(hd-?)?\d+\s*$/i.test(q.q);
    // Matches are taken from the GIN indexes first (MATERIALIZED, no ORDER BY): ordering by id with a
    // LIMIT inside would let the planner walk the primary key backwards through millions of rows
    // looking for a rare word.
    const rows = await this.db.$queryRaw<{ id: number }[]>`
      WITH query AS (SELECT plainto_tsquery('simple', ${textual ? words : ''}) AS tsq),
      by_subject AS MATERIALIZED (SELECT t.id AS ticket_id FROM tickets t, query WHERE ${textual} AND t.subject_tsv @@ query.tsq LIMIT 2000),
      by_body AS MATERIALIZED (SELECT m.ticket_id FROM messages m, query WHERE ${textual} AND m.body_tsv @@ query.tsq LIMIT 2000),
      by_customer AS MATERIALIZED (
        SELECT t.id AS ticket_id FROM tickets t
        WHERE ${textual} AND t.customer_id IN (SELECT c.id FROM customers c WHERE c.email ILIKE ${like} OR c.name ILIKE ${like} LIMIT 50)
        LIMIT 2000),
      candidates AS (
        SELECT id AS ticket_id FROM tickets WHERE id = ${number ?? -1}
        UNION SELECT ticket_id FROM by_subject
        UNION SELECT ticket_id FROM by_body
        UNION SELECT ticket_id FROM by_customer
      )
      SELECT t.id FROM tickets t JOIN candidates c ON c.ticket_id = t.id
      WHERE (${teams === undefined} OR t.team_id = ANY(${teams ?? []}::int[]))
        AND (${q.status ?? null}::ticket_status IS NULL OR t.status = ${q.status ?? null}::ticket_status)
      ORDER BY (t.id = ${number ?? -1}) DESC, t.updated_at DESC
      LIMIT ${q.limit}`;
    const ids = rows.map((r) => r.id);
    const tickets = await this.db.ticket.findMany({ where: { id: { in: ids } }, include: summaryInclude });
    const byId = new Map(tickets.map((t) => [t.id, t]));
    return { items: ids.map((id) => byId.get(id)!).filter(Boolean).map(presentTicket), serverNow: await this.serverNow() };
  }

  async detail(user: StaffUser, id: number) {
    const base = await this.access.ticket(user, id);
    const [ticket, team, messages, events, children, names, serverNow] = await Promise.all([
      this.db.ticket.findUniqueOrThrow({ where: { id }, include: summaryInclude }),
      this.db.team.findUniqueOrThrow({ where: { id: base.teamId }, select: { id: true, name: true, timezone: true } }),
      this.db.message.findMany({ where: { ticketId: id }, include: { attachments: true }, orderBy: { id: 'asc' } }),
      this.db.ticketEvent.findMany({ where: { ticketId: id }, orderBy: { id: 'asc' } }),
      this.db.ticket.findMany({ where: { mergedIntoId: id }, select: { id: true }, orderBy: { id: 'asc' } }),
      this.names.all(),
      this.serverNow(),
    ]);
    const role = user.role;
    return {
      ticket: presentTicket(ticket),
      team,
      messages: messages.map((m) => presentMessage(m, names, ticket.customer.name)),
      events: events.map((e) => presentEvent(e, names)),
      mergedChildren: children.map((c) => ({ id: c.id, ref: `HD-${String(c.id).padStart(6, '0')}` })),
      allowedStatuses: ticket.mergedIntoId ? [] : allowedTargets(ticket.status, role),
      serverNow,
    };
  }

  /** History replay for a reconnecting client: events after `after` (ticket or team stream). */
  async events(user: StaffUser, opts: { ticketId?: number; teamId?: number; after: number }) {
    if (opts.ticketId) await this.access.ticket(user, opts.ticketId);
    if (opts.teamId) this.access.assertTeam(user, opts.teamId);
    const teams = this.access.visibleTeams(user);
    const rows = await this.db.ticketEvent.findMany({
      where: {
        id: { gt: opts.after },
        ...(opts.ticketId ? { ticketId: opts.ticketId } : opts.teamId ? { teamId: opts.teamId } : teams ? { teamId: { in: teams } } : {}),
      },
      orderBy: { id: 'asc' },
      take: 500,
    });
    const names = await this.names.all();
    return { items: rows.map((e) => presentEvent(e, names)), serverNow: await this.serverNow() };
  }

  async messages(ids: number[]) {
    const [rows, names] = await Promise.all([
      this.db.message.findMany({ where: { id: { in: ids } }, include: { attachments: true, ticket: { include: { customer: true } } }, orderBy: { id: 'asc' } }),
      this.names.all(),
    ]);
    return rows.map((m) => presentMessage(m, names, m.ticket.customer.name));
  }

  async summary(id: number) {
    return presentTicket(await this.db.ticket.findUniqueOrThrow({ where: { id }, include: summaryInclude }));
  }
}
