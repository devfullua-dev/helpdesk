import { Body, Controller, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { setShift } from '@helpdesk/core';
import { LoginInput, LoginSchema, ShiftSchema } from '@helpdesk/shared';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { sessionTokenFrom } from '../auth/auth.guard';
import { AuthService } from '../auth/auth.service';
import { SESSION_COOKIE, StaffUser } from '../auth/auth.types';
import { CurrentUser, Public } from '../auth/decorators';
import { AgentView, LoginResult, Me, NotificationList, Ok, TeamView } from '../http/dto';
import { ApiErrors, ZBody, ZOk } from '../http/openapi';
import { zp } from '../http/zod.pipe';
import { EffectsService } from '../infra/effects.service';
import { PrismaService } from '../infra/prisma.service';
import { actorOf } from '../tickets/tickets.controller';
import { presentAgent, presentTeam } from './present';

const ReadSchema = z.object({ ids: z.array(z.number().int().positive()).max(500).optional() });

@ApiTags('staff')
@Controller()
export class StaffController {
  constructor(private readonly auth: AuthService, private readonly prisma: PrismaService, private readonly fx: EffectsService) {}

  private async me(id: number) {
    const u = await this.prisma.client.user.findUniqueOrThrow({ where: { id }, include: { teams: true } });
    return { ...presentAgent(u), teamIds: u.teams.map((t) => t.teamId) };
  }

  @Public()
  @Post('auth/login')
  @HttpCode(200)
  @ApiOperation({ operationId: 'login', summary: 'Staff sign-in; sets an HttpOnly session cookie (the token is also returned for API clients)' })
  @ZBody(LoginSchema)
  @ZOk(LoginResult)
  @ApiErrors(401)
  async login(@Body(zp(LoginSchema)) body: LoginInput, @Res({ passthrough: true }) res: Response) {
    const s = await this.auth.login(body.email, body.password);
    res.cookie(SESSION_COOKIE, s.token, { httpOnly: true, sameSite: 'lax', path: '/', expires: s.expiresAt });
    const { openCount, maxOpenTickets, languages } = await this.me(s.user.id);
    return { user: { ...s.user, openCount, maxOpenTickets, languages }, token: s.token, expiresAt: s.expiresAt.toISOString() };
  }

  @Public()
  @Post('auth/logout')
  @HttpCode(200)
  @ApiOperation({ operationId: 'logout', summary: 'Sign out' })
  @ZOk(Ok)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const token = sessionTokenFrom(req);
    if (token) await this.auth.logout(token);
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true as const };
  }

  @Get('me')
  @ApiOperation({ operationId: 'me', summary: 'Current staff member' })
  @ZOk(Me)
  @ApiErrors(401)
  async getMe(@CurrentUser() user: StaffUser) {
    const m = await this.me(user.id);
    return { id: m.id, email: m.email, name: m.name, role: m.role, teamIds: m.teamIds, onShift: m.onShift, openCount: m.openCount, maxOpenTickets: m.maxOpenTickets, languages: m.languages };
  }

  @Post('me/shift')
  @HttpCode(200)
  @ApiOperation({
    operationId: 'setShift',
    summary: 'Go on / off shift',
    description: 'Going off returns to the team queue every active ticket without a reply to the customer in the last hour.',
  })
  @ZBody(ShiftSchema)
  @ZOk(Me)
  @ApiErrors(401)
  async shift(@CurrentUser() user: StaffUser, @Body(zp(ShiftSchema)) body: z.infer<typeof ShiftSchema>) {
    const res = await setShift(this.prisma.client, user.id, body.onShift, actorOf(user));
    await this.fx.run(res.effects);
    return this.getMe(user);
  }

  @Get('teams')
  @ApiOperation({ operationId: 'listTeams', summary: 'Teams with their calendars' })
  @ZOk(z.array(TeamView))
  @ApiErrors(401)
  async teams() {
    return (await this.prisma.client.team.findMany({ orderBy: { id: 'asc' } })).map(presentTeam);
  }

  @Get('agents')
  @ApiOperation({ operationId: 'listAgents', summary: 'Staff of the visible teams with their load (for transfer and dashboards)' })
  @ZOk(z.array(AgentView))
  @ApiErrors(401)
  async agents(@CurrentUser() user: StaffUser) {
    const rows = await this.prisma.client.user.findMany({
      where: user.role === 'admin' ? {} : { teams: { some: { teamId: { in: user.teamIds } } } },
      include: { teams: true },
      orderBy: { id: 'asc' },
    });
    return rows.map((u) => ({ ...presentAgent(u), teamIds: u.teams.map((t) => t.teamId) }));
  }

  @Get('notifications')
  @ApiOperation({ operationId: 'notifications', summary: 'Latest notifications (SLA warnings, escalations, assignments)' })
  @ZOk(NotificationList)
  @ApiErrors(401)
  async notifications(@CurrentUser() user: StaffUser) {
    const [items, unread] = await Promise.all([
      this.prisma.client.notification.findMany({ where: { userId: user.id }, orderBy: { id: 'desc' }, take: 50 }),
      this.prisma.client.notification.count({ where: { userId: user.id, readAt: null } }),
    ]);
    return {
      items: items.map((n) => ({ id: n.id, type: n.type, ticketId: n.ticketId, data: n.data as Record<string, unknown>, createdAt: n.createdAt.toISOString(), readAt: n.readAt?.toISOString() ?? null })),
      unread,
    };
  }

  @Post('notifications/read')
  @HttpCode(200)
  @ApiOperation({ operationId: 'readNotifications', summary: 'Mark notifications as read (all when ids are omitted)' })
  @ZBody(ReadSchema)
  @ZOk(Ok)
  @ApiErrors(401)
  async read(@CurrentUser() user: StaffUser, @Body(zp(ReadSchema)) body: z.infer<typeof ReadSchema>) {
    await this.prisma.client.notification.updateMany({
      where: { userId: user.id, readAt: null, ...(body.ids ? { id: { in: body.ids } } : {}) },
      data: { readAt: new Date() },
    });
    return { ok: true as const };
  }
}

