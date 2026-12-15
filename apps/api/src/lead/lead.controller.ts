import { Controller, Get, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { appNow, Prisma } from '@helpdesk/core';
import { ReportQuery, ReportQuerySchema } from '@helpdesk/shared';
import { z } from 'zod';
import { AccessService } from '../auth/access.service';
import type { StaffUser } from '../auth/auth.types';
import { CurrentUser, Roles } from '../auth/decorators';
import { Dashboard, Report } from '../http/dto';
import { ApiErrors, ZOk, ZQuery } from '../http/openapi';
import { zp } from '../http/zod.pipe';
import { PrismaService } from '../infra/prisma.service';
import { presentAgent } from '../staff/present';
import { presentTicket, summaryInclude } from '../tickets/present';

const DashboardQuery = z.object({ teamId: z.coerce.number().int().positive().optional() });

/** "At risk": active, not breached yet, and the 80% warning of a pending clock has passed. */
const ACTIVE = ['new', 'open', 'waiting_customer', 'on_hold'] as const;

interface StatRow {
  team_id: number | null;
  assignee_id: number | null;
  g_team: number;
  g_agent: number;
  tickets: bigint;
  fr_med: number | null;
  fr_p90: number | null;
  res_med: number | null;
  res_p90: number | null;
  sla_met: number | null;
  rating_avg: number | null;
  ratings: bigint;
}

@ApiTags('lead')
@Controller()
@Roles('lead', 'admin')
export class LeadController {
  constructor(private readonly prisma: PrismaService, private readonly access: AccessService) {}

  private teamsFor(user: StaffUser, teamId?: number): number[] | undefined {
    if (teamId) {
      this.access.assertManages(user, teamId);
      return [teamId];
    }
    return this.access.visibleTeams(user);
  }

  @Get('dashboard')
  @ApiOperation({ operationId: 'dashboard', summary: 'Agent load, unassigned queue, tickets at risk and breached (live via sockets)' })
  @ZQuery(DashboardQuery)
  @ZOk(Dashboard)
  @ApiErrors(401, 403)
  async dashboard(@CurrentUser() user: StaffUser, @Query(zp(DashboardQuery)) q: z.infer<typeof DashboardQuery>) {
    const db = this.prisma.client;
    const teams = this.teamsFor(user, q.teamId);
    const teamFilter = teams ? { teamId: { in: teams } } : {};
    const now = await appNow(db);
    const active: Prisma.TicketWhereInput = { ...teamFilter, status: { in: [...ACTIVE] }, mergedIntoId: null };
    const breached: Prisma.TicketWhereInput = {
      ...active,
      OR: [{ frBreachedAt: { not: null }, firstResponseAt: null }, { resBreachedAt: { not: null } }],
    };
    const atRisk: Prisma.TicketWhereInput = {
      ...active,
      frBreachedAt: null,
      resBreachedAt: null,
      OR: [{ frWarnedAt: { not: null }, firstResponseAt: null }, { resWarnedAt: { not: null }, slaPausedAt: null }],
    };
    const [teamRows, counts, agents, unassigned, risk, late] = await Promise.all([
      db.team.findMany({ where: teams ? { id: { in: teams } } : {}, orderBy: { id: 'asc' } }),
      db.$queryRaw<{ team_id: number; unassigned: bigint; active: bigint; at_risk: bigint; breached: bigint }[]>`
        SELECT team_id,
          count(*) FILTER (WHERE assignee_id IS NULL) AS unassigned,
          count(*) AS active,
          count(*) FILTER (WHERE fr_breached_at IS NULL AND res_breached_at IS NULL
            AND ((fr_warned_at IS NOT NULL AND first_response_at IS NULL) OR (res_warned_at IS NOT NULL AND sla_paused_at IS NULL))) AS at_risk,
          count(*) FILTER (WHERE (fr_breached_at IS NOT NULL AND first_response_at IS NULL) OR res_breached_at IS NOT NULL) AS breached
        FROM tickets
        WHERE status IN ('new', 'open', 'waiting_customer', 'on_hold') AND merged_into_id IS NULL
          AND (${teams === undefined} OR team_id = ANY(${teams ?? []}::int[]))
        GROUP BY team_id`,
      db.user.findMany({
        where: { disabledAt: null, ...(teams ? { teams: { some: { teamId: { in: teams } } } } : {}) },
        include: { teams: true },
        orderBy: [{ onShift: 'desc' }, { name: 'asc' }],
      }),
      db.ticket.findMany({ where: { ...active, assigneeId: null }, include: summaryInclude, orderBy: [{ queuedAt: 'asc' }, { id: 'asc' }], take: 50 }),
      db.ticket.findMany({ where: atRisk, include: summaryInclude, orderBy: [{ slaNextDueAt: { sort: 'asc', nulls: 'last' } }], take: 50 }),
      db.ticket.findMany({ where: breached, include: summaryInclude, orderBy: [{ slaNextDueAt: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }], take: 50 }),
    ]);
    const byTeam = new Map(counts.map((c) => [c.team_id, c]));
    return {
      teams: teamRows.map((t) => {
        const c = byTeam.get(t.id);
        return { id: t.id, name: t.name, unassigned: Number(c?.unassigned ?? 0), active: Number(c?.active ?? 0), atRisk: Number(c?.at_risk ?? 0), breached: Number(c?.breached ?? 0) };
      }),
      agents: agents.map((u) => ({ ...presentAgent(u), teamIds: u.teams.map((m) => m.teamId) })),
      unassigned: unassigned.map(presentTicket),
      atRisk: risk.map(presentTicket),
      breached: late.map(presentTicket),
      serverNow: now.toISOString(),
    };
  }

  @Get('reports')
  @ApiOperation({
    operationId: 'report',
    summary: 'Report for tickets created in [from, to] (calendar dates in each team\'s time zone): first response and resolution (median, p90, minutes), SLA share, ratings',
  })
  @ZQuery(ReportQuerySchema)
  @ZOk(Report)
  @ApiErrors(401, 403)
  async report(@CurrentUser() user: StaffUser, @Query(zp(ReportQuerySchema)) q: ReportQuery) {
    const started = Date.now();
    const teams = this.teamsFor(user, q.teamId);
    // The period is in calendar days of each team's own time zone (Kyiv and Warsaw days start an hour
    // apart): one created_at range per team over the (created_at, team_id) covering index.
    // GROUPING SETS gives total, per team and per agent in one pass.
    const rows = await this.prisma.client.$queryRaw<StatRow[]>`
      WITH ranges AS (
        SELECT id AS team_id,
               ${q.from}::date::timestamp AT TIME ZONE timezone AS since,
               (${q.to}::date + 1)::timestamp AT TIME ZONE timezone AS until
        FROM teams
        WHERE (${teams === undefined} OR id = ANY(${teams ?? []}::int[]))
      )
      SELECT t.team_id, t.assignee_id, GROUPING(t.team_id) AS g_team, GROUPING(t.assignee_id) AS g_agent,
        count(*) AS tickets,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM t.first_response_at - t.created_at) / 60) AS fr_med,
        percentile_cont(0.9) WITHIN GROUP (ORDER BY extract(epoch FROM t.first_response_at - t.created_at) / 60) AS fr_p90,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM t.resolved_at - t.created_at) / 60) AS res_med,
        percentile_cont(0.9) WITHIN GROUP (ORDER BY extract(epoch FROM t.resolved_at - t.created_at) / 60) AS res_p90,
        avg(CASE WHEN t.fr_met IS NULL AND t.res_met IS NULL THEN NULL
                 WHEN coalesce(t.fr_met, true) AND coalesce(t.res_met, true) THEN 1.0 ELSE 0.0 END) AS sla_met,
        avg(s.rating)::float8 AS rating_avg,
        count(s.rating) AS ratings
      FROM ranges r
      JOIN tickets t ON t.team_id = r.team_id AND t.created_at >= r.since AND t.created_at < r.until
      LEFT JOIN surveys s ON s.ticket_id = t.id AND s.rating IS NOT NULL
      WHERE t.merged_into_id IS NULL
        AND (${q.agentId ?? null}::int IS NULL OR t.assignee_id = ${q.agentId ?? null}::int)
      GROUP BY GROUPING SETS ((), (t.team_id), (t.assignee_id))`;
    const [teamNames, agentNames] = await Promise.all([
      this.prisma.client.team.findMany({ select: { id: true, name: true } }),
      this.prisma.client.user.findMany({ select: { id: true, name: true } }),
    ]);
    const tn = new Map(teamNames.map((t) => [t.id, t.name]));
    const an = new Map(agentNames.map((a) => [a.id, a.name]));
    const stat = (r: StatRow | undefined) => ({
      tickets: Number(r?.tickets ?? 0),
      firstResponseMedianMin: round(r?.fr_med),
      firstResponseP90Min: round(r?.fr_p90),
      resolutionMedianMin: round(r?.res_med),
      resolutionP90Min: round(r?.res_p90),
      slaMetShare: r?.sla_met === null || r?.sla_met === undefined ? null : Math.round(Number(r.sla_met) * 1000) / 1000,
      ratingAvg: r?.rating_avg === null || r?.rating_avg === undefined ? null : Math.round(Number(r.rating_avg) * 100) / 100,
      ratings: Number(r?.ratings ?? 0),
    });
    const total = rows.find((r) => Number(r.g_team) === 1 && Number(r.g_agent) === 1);
    return {
      from: q.from,
      to: q.to,
      total: stat(total),
      byTeam: rows
        .filter((r) => Number(r.g_team) === 0)
        .map((r) => ({ teamId: r.team_id!, name: tn.get(r.team_id!) ?? `#${r.team_id}`, ...stat(r) }))
        .sort((a, b) => a.teamId - b.teamId),
      byAgent: rows
        .filter((r) => Number(r.g_agent) === 0 && r.assignee_id !== null)
        .map((r) => ({ agentId: r.assignee_id!, name: an.get(r.assignee_id!) ?? `#${r.assignee_id}`, ...stat(r) }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      tookMs: Date.now() - started,
    };
  }
}

function round(v: number | null | undefined): number | null {
  return v === null || v === undefined ? null : Math.round(Number(v) * 10) / 10;
}
