import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { AppError, hashPassword, JobSpec, QueueName, QUEUES, recomputeSla, lockTicket, setShift } from '@helpdesk/core';
import { AgentInput, AgentSchema, RoutingRuleInput, RoutingRuleSchema, TeamInput, TeamSchema } from '@helpdesk/shared';
import { z } from 'zod';
import type { StaffUser } from '../auth/auth.types';
import { CurrentUser, Roles } from '../auth/decorators';
import { AgentView, JobFailureView, Ok, RoutingRuleView, TeamView } from '../http/dto';
import { ApiErrors, IdParam, ZBody, ZOk } from '../http/openapi';
import { IdPipe, zp } from '../http/zod.pipe';
import { EffectsService } from '../infra/effects.service';
import { PrismaService } from '../infra/prisma.service';
import { QueuesService } from '../infra/queues.service';
import { presentAgent, presentTeam } from '../staff/present';
import { actorOf } from '../tickets/tickets.controller';

@ApiTags('admin')
@Controller('admin')
@Roles('admin')
export class AdminController {
  constructor(private readonly prisma: PrismaService, private readonly fx: EffectsService, private readonly queues: QueuesService) {}

  private get db() {
    return this.prisma.client;
  }

  // ---------- teams

  @Post('teams')
  @ApiOperation({ operationId: 'createTeam', summary: 'Create a team with working hours, time zone and holidays' })
  @ZBody(TeamSchema)
  @ZOk(TeamView, 201)
  @ApiErrors(401, 403, 409)
  async createTeam(@Body(zp(TeamSchema)) body: TeamInput) {
    const t = await this.db.team.create({ data: teamData(body) });
    return presentTeam(t);
  }

  @Put('teams/:id')
  @ApiOperation({ operationId: 'updateTeam', summary: 'Update a team; SLA deadlines of its active tickets are recomputed with the new calendar' })
  @IdParam()
  @ZBody(TeamSchema)
  @ZOk(TeamView)
  @ApiErrors(401, 403, 404, 409)
  async updateTeam(@Param('id', IdPipe) id: number, @Body(zp(TeamSchema)) body: TeamInput) {
    const t = await this.db.team.update({ where: { id }, data: teamData(body) });
    const active = await this.db.ticket.findMany({
      where: { teamId: id, status: { in: ['new', 'open', 'waiting_customer', 'on_hold'] } },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    for (let i = 0; i < active.length; i += 100) {
      const chunk = active.slice(i, i + 100);
      await this.fx.tx(async (ctx) => {
        for (const { id: ticketId } of chunk) {
          const locked = await lockTicket(ctx, ticketId);
          if (locked.teamId === id) await recomputeSla(ctx, locked, true);
        }
      });
    }
    return presentTeam(t);
  }

  // ---------- agents

  @Get('agents')
  @ApiOperation({ operationId: 'adminListAgents', summary: 'All staff (including disabled)' })
  @ZOk(z.array(AgentView))
  @ApiErrors(401, 403)
  async agents() {
    const rows = await this.db.user.findMany({ include: { teams: true }, orderBy: { id: 'asc' } });
    return rows.map((u) => ({ ...presentAgent(u), teamIds: u.teams.map((m) => m.teamId) }));
  }

  @Post('agents')
  @ApiOperation({ operationId: 'createAgent', summary: 'Add a staff member to teams with a ticket limit and languages' })
  @ZBody(AgentSchema)
  @ZOk(AgentView, 201)
  @ApiErrors(401, 403, 409)
  async createAgent(@Body(zp(AgentSchema)) body: AgentInput) {
    if (!body.password) throw validation('password', 'Для нового співробітника потрібен пароль');
    await this.assertTeams(body.teamIds);
    const u = await this.db.user.create({
      data: {
        email: body.email.toLowerCase(),
        name: body.name,
        role: body.role,
        passwordHash: await hashPassword(body.password),
        maxOpenTickets: body.maxOpenTickets,
        languages: body.languages,
        teams: { create: body.teamIds.map((teamId) => ({ teamId })) },
      },
      include: { teams: true },
    });
    return { ...presentAgent(u), teamIds: u.teams.map((m) => m.teamId) };
  }

  @Put('agents/:id')
  @ApiOperation({
    operationId: 'updateAgent',
    summary: 'Update teams, limit, languages, role',
    description: 'A limit below the current number of open tickets is refused (409 AGENT_AT_CAPACITY).',
  })
  @IdParam()
  @ZBody(AgentSchema)
  @ZOk(AgentView)
  @ApiErrors(401, 403, 404, 409)
  async updateAgent(@Param('id', IdPipe) id: number, @Body(zp(AgentSchema)) body: AgentInput) {
    await this.assertTeams(body.teamIds);
    await this.fx.tx(async (ctx) => {
      // same lock order as assignment: team locks first, then the user row
      for (const teamId of [...body.teamIds].sort((a, b) => a - b)) await ctx.tx.$executeRaw`SELECT pg_advisory_xact_lock(7001, ${teamId})`;
      const [user] = await ctx.tx.$queryRaw<{ open_count: number }[]>`SELECT open_count FROM users WHERE id = ${id} FOR UPDATE`;
      if (!user) throw new AppError('NOT_FOUND', 404, 'Співробітника не знайдено');
      if (body.maxOpenTickets < user.open_count) {
        throw new AppError('AGENT_AT_CAPACITY', 409, `Зараз у співробітника ${user.open_count} відкритих тікетів — ліміт не може бути меншим`);
      }
      await ctx.tx.user.update({
        where: { id },
        data: {
          email: body.email.toLowerCase(),
          name: body.name,
          role: body.role,
          maxOpenTickets: body.maxOpenTickets,
          languages: body.languages,
          ...(body.password ? { passwordHash: await hashPassword(body.password) } : {}),
        },
      });
      await ctx.tx.teamMember.deleteMany({ where: { userId: id, teamId: { notIn: body.teamIds } } });
      await ctx.tx.teamMember.createMany({ data: body.teamIds.map((teamId) => ({ teamId, userId: id })), skipDuplicates: true });
      body.teamIds.forEach((t) => ctx.effects.assignTeams.add(t)); // a higher limit or new language may free a slot
      ctx.effects.users.add(id);
    });
    const u = await this.db.user.findUniqueOrThrow({ where: { id }, include: { teams: true } });
    return { ...presentAgent(u), teamIds: u.teams.map((m) => m.teamId) };
  }

  @Post('agents/:id/disable')
  @HttpCode(200)
  @ApiOperation({ operationId: 'disableAgent', summary: 'Disable a staff member: off shift (unanswered tickets back to the queue), sessions revoked' })
  @IdParam()
  @ZOk(Ok)
  @ApiErrors(401, 403, 404)
  async disable(@CurrentUser() admin: StaffUser, @Param('id', IdPipe) id: number) {
    if (id === admin.id) throw new AppError('FORBIDDEN', 403, 'Не можна вимкнути самого себе');
    const res = await setShift(this.db, id, false, actorOf(admin)).catch((err: unknown) => {
      if (err instanceof AppError && err.code === 'NOT_FOUND') throw err;
      throw err;
    });
    await this.fx.run(res.effects);
    await this.db.user.update({ where: { id }, data: { disabledAt: new Date() } });
    await this.db.session.deleteMany({ where: { userId: id } });
    return { ok: true as const };
  }

  // ---------- routing

  @Get('routing-rules')
  @ApiOperation({ operationId: 'listRoutingRules', summary: 'Routing rules in evaluation order (first match wins)' })
  @ZOk(z.array(RoutingRuleView))
  @ApiErrors(401, 403)
  async rules() {
    return (await this.db.routingRule.findMany({ orderBy: [{ position: 'asc' }, { id: 'asc' }] })).map(presentRule);
  }

  @Post('routing-rules')
  @ApiOperation({ operationId: 'createRoutingRule', summary: 'Rule by recipient address, subject keywords, language' })
  @ZBody(RoutingRuleSchema)
  @ZOk(RoutingRuleView, 201)
  @ApiErrors(401, 403)
  async createRule(@Body(zp(RoutingRuleSchema)) body: RoutingRuleInput) {
    await this.assertTeams([body.teamId]);
    return presentRule(await this.db.routingRule.create({ data: ruleData(body) }));
  }

  @Put('routing-rules/:id')
  @ApiOperation({ operationId: 'updateRoutingRule', summary: 'Update a routing rule' })
  @IdParam()
  @ZBody(RoutingRuleSchema)
  @ZOk(RoutingRuleView)
  @ApiErrors(401, 403, 404)
  async updateRule(@Param('id', IdPipe) id: number, @Body(zp(RoutingRuleSchema)) body: RoutingRuleInput) {
    await this.assertTeams([body.teamId]);
    return presentRule(await this.db.routingRule.update({ where: { id }, data: ruleData(body) }));
  }

  @Delete('routing-rules/:id')
  @ApiOperation({ operationId: 'deleteRoutingRule', summary: 'Delete a routing rule' })
  @IdParam()
  @ZOk(Ok)
  @ApiErrors(401, 403, 404)
  async deleteRule(@Param('id', IdPipe) id: number) {
    await this.db.routingRule.delete({ where: { id } });
    return { ok: true as const };
  }

  // ---------- failed jobs

  @Get('job-failures')
  @ApiOperation({ operationId: 'jobFailures', summary: 'Background jobs that exhausted their retries' })
  @ZOk(z.array(JobFailureView))
  @ApiErrors(401, 403)
  async failures() {
    const rows = await this.db.jobFailure.findMany({ orderBy: [{ resolvedAt: { sort: 'desc', nulls: 'first' } }, { id: 'desc' }], take: 200 });
    return rows.map((f) => ({ ...f, failedAt: f.failedAt.toISOString(), resolvedAt: f.resolvedAt?.toISOString() ?? null }));
  }

  @Post('job-failures/:id/retry')
  @HttpCode(200)
  @ApiOperation({ operationId: 'retryJobFailure', summary: 'Enqueue the failed job again (handlers are idempotent)' })
  @IdParam()
  @ZOk(Ok)
  @ApiErrors(401, 403, 404, 409)
  async retry(@Param('id', IdPipe) id: number) {
    const f = await this.db.jobFailure.findUnique({ where: { id } });
    if (!f) throw new AppError('NOT_FOUND', 404, 'Запис не знайдено');
    if (!(Object.values(QUEUES) as string[]).includes(f.queue)) throw new AppError('CONFLICT', 409, 'Невідома черга');
    const spec: JobSpec = { queue: f.queue as QueueName, name: f.jobName, jobId: `${f.jobKey}-retry-${Date.now()}`, data: f.payload as Record<string, number> };
    if (f.queue === 'outbound') {
      // the outbox row is the retry state: give the mail a fresh set of attempts
      const outboundId = Number((f.payload as { outboundId?: number }).outboundId);
      await this.db.$executeRaw`UPDATE outbound_emails SET status = 'pending', attempts = 0, next_attempt_at = app_now(), locked_until = NULL WHERE id = ${outboundId} AND status = 'failed'`;
    }
    if (f.queue === 'inbound') {
      // same for inbound mail: the sweeper picks it up again and a new failure is reported again
      const inboundId = Number((f.payload as { inboundId?: number }).inboundId);
      await this.db.$executeRaw`UPDATE inbound_emails SET attempts = 0 WHERE id = ${inboundId} AND processed_at IS NULL`;
    }
    await this.queues.add([spec]);
    await this.db.$executeRaw`UPDATE job_failures SET resolved_at = app_now() WHERE id = ${id}`;
    return { ok: true as const };
  }

  private async assertTeams(ids: number[]): Promise<void> {
    if (ids.length === 0) return;
    const n = await this.db.team.count({ where: { id: { in: ids } } });
    if (n !== new Set(ids).size) throw validation('teamIds', 'Команду не знайдено');
  }
}

function validation(path: string, message: string): AppError {
  return new AppError('VALIDATION_FAILED', 400, message, { issues: [{ path, message }] });
}

function teamData(body: TeamInput) {
  return {
    name: body.name,
    defaultLanguage: body.defaultLanguage,
    timezone: body.calendar.timezone,
    weekly: body.calendar.weekly,
    holidays: body.calendar.holidays,
    dayLengthMinutes: body.calendar.dayLengthMinutes ?? null,
  };
}

function ruleData(body: RoutingRuleInput) {
  return {
    name: body.name,
    position: body.position,
    toAddress: body.toAddress?.toLowerCase() ?? null,
    subjectKeywords: body.subjectKeywords,
    language: body.language ?? null,
    teamId: body.teamId,
    priority: body.priority ?? null,
    enabled: body.enabled,
  };
}

function presentRule(r: { id: number; name: string; position: number; toAddress: string | null; subjectKeywords: string[]; language: string | null; teamId: number; priority: 'urgent' | 'high' | 'normal' | 'low' | null; enabled: boolean }) {
  return { ...r };
}
