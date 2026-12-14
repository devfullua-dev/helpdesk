import { Body, Controller, Get, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import {
  addAgentMessage,
  AppError,
  applyStatus,
  cancelReply,
  changePriority,
  changeTeam,
  Ctx,
  jobs,
  lockTicket,
  lockTickets,
  mergeTickets,
  takeTicket,
  transferTicket,
  unassignTicket,
} from '@helpdesk/core';
import {
  AgentReplyInput,
  AgentReplySchema,
  ChangePrioritySchema,
  ChangeStatusSchema,
  ChangeTeamSchema,
  MergeSchema,
  QueueQuery,
  QueueQuerySchema,
  SearchQuery,
  SearchQuerySchema,
  TransferSchema,
} from '@helpdesk/shared';
import type { Response } from 'express';
import { z } from 'zod';
import { AccessService } from '../auth/access.service';
import type { StaffUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators';
import { EventsPage, MessageView, NewMessagesConflict, TicketDetail, TicketList, TicketSummary } from '../http/dto';
import { ApiErrors, IdParam, toJsonSchema, ZBody, ZOk, ZQuery } from '../http/openapi';
import { IdPipe, zp } from '../http/zod.pipe';
import { EffectsService } from '../infra/effects.service';
import { PrismaService } from '../infra/prisma.service';
import { QueuesService } from '../infra/queues.service';
import { TicketsQuery } from './tickets.query';

const EventsQuerySchema = z.object({
  after: z.coerce.number().int().min(0).default(0),
  teamId: z.coerce.number().int().positive().optional(),
});

export const actorOf = (u: StaffUser) => ({ kind: u.role, userId: u.id });

@ApiTags('tickets')
@Controller()
export class TicketsController {
  constructor(
    private readonly query: TicketsQuery,
    private readonly fx: EffectsService,
    private readonly access: AccessService,
    private readonly prisma: PrismaService,
    private readonly queues: QueuesService,
  ) {}

  /** Locks the ticket and checks the user may act on it (team membership is re-checked under the lock). */
  private async lockVisible(ctx: Ctx, user: StaffUser, id: number) {
    const t = await lockTicket(ctx, id);
    if (!this.access.canSeeTeam(user, t.teamId)) throw new AppError('FORBIDDEN', 403, 'Тікет іншої команди');
    return t;
  }

  @Get('tickets/queue')
  @ApiOperation({ operationId: 'queue', summary: 'Agent queue (mine / team / unassigned), sorted by SLA deadline' })
  @ZQuery(QueueQuerySchema)
  @ZOk(TicketList)
  @ApiErrors(401, 403)
  queue(@CurrentUser() user: StaffUser, @Query(zp(QueueQuerySchema)) q: QueueQuery) {
    return this.query.queue(user, q);
  }

  @Get('tickets/search')
  @ApiOperation({ operationId: 'searchTickets', summary: 'Search by number, customer, subject and message text' })
  @ZQuery(SearchQuerySchema)
  @ZOk(TicketList)
  @ApiErrors(401)
  search(@CurrentUser() user: StaffUser, @Query(zp(SearchQuerySchema)) q: SearchQuery) {
    return this.query.search(user, q);
  }

  @Get('tickets/:id')
  @ApiOperation({ operationId: 'getTicket', summary: 'Ticket with correspondence (including internal notes) and history' })
  @IdParam()
  @ZOk(TicketDetail)
  @ApiErrors(401, 403, 404)
  detail(@CurrentUser() user: StaffUser, @Param('id', IdPipe) id: number) {
    return this.query.detail(user, id);
  }

  @Get('tickets/:id/events')
  @ApiOperation({ operationId: 'ticketEvents', summary: 'History events after an id (catch-up after reconnect)' })
  @IdParam()
  @ZQuery(EventsQuerySchema)
  @ZOk(EventsPage)
  @ApiErrors(401, 403, 404)
  ticketEvents(@CurrentUser() user: StaffUser, @Param('id', IdPipe) id: number, @Query(zp(EventsQuerySchema)) q: z.infer<typeof EventsQuerySchema>) {
    return this.query.events(user, { ticketId: id, after: q.after });
  }

  @Get('events')
  @ApiOperation({ operationId: 'events', summary: 'Events of the visible teams after an id (queue/dashboard catch-up)' })
  @ZQuery(EventsQuerySchema)
  @ZOk(EventsPage)
  @ApiErrors(401, 403)
  events(@CurrentUser() user: StaffUser, @Query(zp(EventsQuerySchema)) q: z.infer<typeof EventsQuerySchema>) {
    return this.query.events(user, { teamId: q.teamId, after: q.after });
  }

  @Post('tickets/:id/messages')
  @ApiOperation({
    operationId: 'postMessage',
    summary: 'Reply to the customer (sent after the undo window) or add an internal note',
    description: '409 TICKET_HAS_NEW_MESSAGES when newer customer-visible messages exist and `confirm` is false.',
  })
  @IdParam()
  @ZBody(AgentReplySchema)
  @ZOk(MessageView, 201)
  @ApiResponse({ status: 409, description: 'TICKET_HAS_NEW_MESSAGES (or another conflict)', schema: toJsonSchema(NewMessagesConflict, 'output') })
  @ApiErrors(401, 403, 404)
  async postMessage(@CurrentUser() user: StaffUser, @Param('id', IdPipe) id: number, @Body(zp(AgentReplySchema)) body: AgentReplyInput) {
    try {
      const message = await this.fx.tx(async (ctx) => {
        await this.lockVisible(ctx, user, id);
        return addAgentMessage(ctx, { ticketId: id, ...body, setStatus: body.setStatus }, actorOf(user));
      });
      return (await this.query.messages([message.id]))[0];
    } catch (err) {
      if (err instanceof AppError && err.code === 'TICKET_HAS_NEW_MESSAGES') {
        const ids = ((err.details?.messages ?? []) as { id: number }[]).map((m) => m.id);
        throw new AppError(err.code, 409, err.message, { messages: await this.query.messages(ids), lastMessageId: err.details?.lastMessageId });
      }
      throw err;
    }
  }

  @Post('messages/:id/cancel')
  @HttpCode(200)
  @ApiOperation({ operationId: 'cancelReply', summary: 'Undo a scheduled reply (only within the undo window)' })
  @IdParam()
  @ZOk(MessageView)
  @ApiErrors(401, 403, 404, 409)
  async cancel(@CurrentUser() user: StaffUser, @Param('id', IdPipe) id: number) {
    const msg = await this.prisma.client.message.findUnique({ where: { id }, select: { ticketId: true } });
    if (!msg) throw new AppError('NOT_FOUND', 404, 'Повідомлення не знайдено');
    await this.access.ticket(user, msg.ticketId);
    const m = await this.fx.tx((ctx) => cancelReply(ctx, id, actorOf(user)));
    // the delayed release job would find nothing to do anyway; drop it so it does not linger
    await this.queues.remove('release', jobs.releaseReply(id, new Date()).jobId);
    return (await this.query.messages([m.id]))[0];
  }

  @Post('tickets/:id/status')
  @HttpCode(200)
  @ApiOperation({ operationId: 'changeStatus', summary: 'Change status (transition table in README)' })
  @IdParam()
  @ZBody(ChangeStatusSchema)
  @ZOk(TicketSummary)
  @ApiErrors(401, 403, 404, 409)
  async status(@CurrentUser() user: StaffUser, @Param('id', IdPipe) id: number, @Body(zp(ChangeStatusSchema)) body: z.infer<typeof ChangeStatusSchema>) {
    await this.fx.tx(async (ctx) => applyStatus(ctx, await this.lockVisible(ctx, user, id), body.status, actorOf(user)));
    return this.query.summary(id);
  }

  @Post('tickets/:id/priority')
  @HttpCode(200)
  @ApiOperation({ operationId: 'changePriority', summary: 'Change priority (SLA recomputed from creation)' })
  @IdParam()
  @ZBody(ChangePrioritySchema)
  @ZOk(TicketSummary)
  @ApiErrors(401, 403, 404, 409)
  async priority(@CurrentUser() user: StaffUser, @Param('id', IdPipe) id: number, @Body(zp(ChangePrioritySchema)) body: z.infer<typeof ChangePrioritySchema>) {
    await this.fx.tx(async (ctx) => {
      await this.lockVisible(ctx, user, id);
      return changePriority(ctx, id, body.priority, actorOf(user));
    });
    return this.query.summary(id);
  }

  @Post('tickets/:id/team')
  @HttpCode(200)
  @ApiOperation({ operationId: 'changeTeam', summary: 'Move to another team (SLA recomputed with its calendar; goes to its queue)' })
  @IdParam()
  @ZBody(ChangeTeamSchema)
  @ZOk(TicketSummary)
  @ApiErrors(401, 403, 404, 409)
  async team(@CurrentUser() user: StaffUser, @Param('id', IdPipe) id: number, @Body(zp(ChangeTeamSchema)) body: z.infer<typeof ChangeTeamSchema>) {
    await this.fx.tx(async (ctx) => {
      await this.lockVisible(ctx, user, id);
      const exists = await ctx.tx.team.findUnique({ where: { id: body.teamId } });
      if (!exists) throw new AppError('VALIDATION_FAILED', 400, 'Команду не знайдено', { issues: [{ path: 'teamId', message: 'Команду не знайдено' }] });
      return changeTeam(ctx, id, body.teamId, actorOf(user));
    });
    return this.query.summary(id);
  }

  @Post('tickets/:id/take')
  @HttpCode(200)
  @ApiOperation({ operationId: 'takeTicket', summary: '"Take it": assign an unassigned ticket to yourself' })
  @IdParam()
  @ZOk(TicketSummary)
  @ApiErrors(401, 403, 404, 409)
  async take(@CurrentUser() user: StaffUser, @Param('id', IdPipe) id: number) {
    await this.fx.tx(async (ctx) => {
      await this.lockVisible(ctx, user, id);
      return takeTicket(ctx, id, actorOf(user));
    });
    return this.query.summary(id);
  }

  @Post('tickets/:id/transfer')
  @HttpCode(200)
  @ApiOperation({ operationId: 'transferTicket', summary: 'Hand over to a colleague (agent: own or unassigned tickets; lead: any ticket of the team)' })
  @IdParam()
  @ZBody(TransferSchema)
  @ZOk(TicketSummary)
  @ApiErrors(401, 403, 404, 409)
  async transfer(@CurrentUser() user: StaffUser, @Param('id', IdPipe) id: number, @Body(zp(TransferSchema)) body: z.infer<typeof TransferSchema>) {
    await this.fx.tx(async (ctx) => {
      const t = await this.lockVisible(ctx, user, id);
      if (user.role === 'agent' && t.assigneeId !== null && t.assigneeId !== user.id) {
        throw new AppError('FORBIDDEN', 403, 'Передати можна лише свій тікет; переназначення — керівнику');
      }
      return transferTicket(ctx, id, body.agentId, actorOf(user));
    });
    return this.query.summary(id);
  }

  @Post('tickets/:id/unassign')
  @HttpCode(200)
  @ApiOperation({ operationId: 'unassignTicket', summary: 'Return to the team queue (lead/admin, or the owner)' })
  @IdParam()
  @ZOk(TicketSummary)
  @ApiErrors(401, 403, 404, 409)
  async unassign(@CurrentUser() user: StaffUser, @Param('id', IdPipe) id: number) {
    await this.fx.tx(async (ctx) => {
      const t = await this.lockVisible(ctx, user, id);
      if (user.role === 'agent' && t.assigneeId !== user.id) throw new AppError('FORBIDDEN', 403, 'Повернути в чергу можна лише свій тікет');
      if (!t.assigneeId) return t;
      return unassignTicket(ctx, t, actorOf(user), 'manual');
    });
    return this.query.summary(id);
  }

  @Post('tickets/:id/merge')
  @HttpCode(200)
  @ApiOperation({ operationId: 'mergeTicket', summary: 'Merge this ticket (duplicate) into another ticket of the same customer' })
  @IdParam()
  @ZBody(MergeSchema)
  @ZOk(TicketSummary)
  @ApiErrors(401, 403, 404, 409)
  async merge(@CurrentUser() user: StaffUser, @Param('id', IdPipe) id: number, @Body(zp(MergeSchema)) body: z.infer<typeof MergeSchema>) {
    await this.fx.tx(async (ctx) => {
      const both = await lockTickets(ctx, [id, body.intoTicketId]);
      for (const t of both.values()) if (!this.access.canSeeTeam(user, t.teamId)) throw new AppError('FORBIDDEN', 403, 'Тікет іншої команди');
      return mergeTickets(ctx, id, body.intoTicketId, actorOf(user));
    });
    return this.query.summary(body.intoTicketId);
  }

  @Get('attachments/:id')
  @ApiOperation({ operationId: 'downloadAttachment', summary: 'Download an attachment (staff)' })
  @IdParam()
  @ApiResponse({ status: 200, description: 'File content', content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } })
  @ApiErrors(401, 403, 404)
  async attachment(@CurrentUser() user: StaffUser, @Param('id', IdPipe) id: number, @Res() res: Response) {
    const a = await this.prisma.client.attachment.findUnique({ where: { id }, include: { message: { select: { ticketId: true } }, blob: true } });
    if (!a?.message) throw new AppError('NOT_FOUND', 404, 'Вкладення не знайдено');
    await this.access.ticket(user, a.message.ticketId);
    sendFile(res, a.filename, a.contentType, a.blob.data);
  }
}

export function sendFile(res: Response, filename: string, contentType: string, data: Uint8Array): void {
  const safeType = /^[\w.+-]+\/[\w.+-]+$/.test(contentType) ? contentType : 'application/octet-stream';
  res.setHeader('content-type', safeType);
  res.setHeader('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
  res.setHeader('x-content-type-options', 'nosniff');
  res.end(Buffer.from(data));
}

