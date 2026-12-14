/// <reference types="multer" />
import { Body, Controller, Get, Param, Post, Res, UploadedFiles, UseInterceptors } from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { ApiBody, ApiConsumes, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import {
  AppError,
  answerSurvey,
  createTicketFromForm,
  customerWebReply,
  getSurvey,
  resolveAccessToken,
  storeAttachments,
  UploadedFile,
} from '@helpdesk/core';
import {
  CreateTicketFormInput,
  CreateTicketFormSchema,
  CustomerReplyInput,
  CustomerReplySchema,
  formatTicketRef,
  MAX_ATTACHMENTS_BYTES,
  SurveyAnswerInput,
  SurveyAnswerSchema,
} from '@helpdesk/shared';
import type { Response } from 'express';
import { z } from 'zod';
import { Public } from '../auth/decorators';
import { CreatedTicket, MessageView, PortalView, SurveyViewDto } from '../http/dto';
import { ApiErrors, IdParam, toJsonSchema, ZBody, ZOk } from '../http/openapi';
import { IdPipe, zp } from '../http/zod.pipe';
import { EffectsService } from '../infra/effects.service';
import { NamesService } from '../infra/names.service';
import { PrismaService } from '../infra/prisma.service';
import { presentMessage } from '../tickets/present';
import { sendFile } from '../tickets/tickets.controller';

const TokenParam = () => ApiParam({ name: 'token', schema: { type: 'string' }, description: 'token from the e-mail link' });

const uploads = FilesInterceptor('files', 10, { limits: { fileSize: MAX_ATTACHMENTS_BYTES, files: 10, fields: 20 } });

function multipartBody(schema: z.ZodObject) {
  const js = toJsonSchema(schema, 'input') as { properties?: Record<string, unknown>; required?: string[] };
  return ApiBody({
    schema: {
      type: 'object',
      required: js.required,
      properties: { ...js.properties, files: { type: 'array', items: { type: 'string', format: 'binary' }, description: 'up to 10 MB in total' } },
    },
  });
}

function files(list: Express.Multer.File[] | undefined): UploadedFile[] {
  const out = (list ?? []).map((f) => ({ filename: Buffer.from(f.originalname, 'latin1').toString('utf8'), contentType: f.mimetype, data: f.buffer }));
  if (out.reduce((s, f) => s + f.data.length, 0) > MAX_ATTACHMENTS_BYTES) throw new AppError('PAYLOAD_TOO_LARGE', 413, 'Вкладення разом більші за 10 МБ');
  return out;
}

/**
 * Customer side. No accounts: the e-mail link carries a token scoped to one ticket. Customers see
 * their own messages and replies that were actually sent — never internal notes, history or staff ids.
 */
@ApiTags('customer')
@Public()
@Controller('public')
export class CustomerController {
  constructor(private readonly prisma: PrismaService, private readonly fx: EffectsService, private readonly names: NamesService) {}

  @Post('tickets')
  @UseInterceptors(uploads)
  @ApiConsumes('multipart/form-data', 'application/json')
  @ApiOperation({ operationId: 'createTicket', summary: 'Contact form: new request (attachments up to 10 MB); the customer gets a mail with the number and a link' })
  @multipartBody(CreateTicketFormSchema)
  @ZOk(CreatedTicket, 201)
  @ApiErrors(413)
  async create(@Body(zp(CreateTicketFormSchema)) body: CreateTicketFormInput, @UploadedFiles() uploaded?: Express.Multer.File[]) {
    const attachments = files(uploaded);
    const { ticket } = await this.fx.tx(async (ctx) => {
      const res = await createTicketFromForm(ctx, { customer: { email: body.email, name: body.name ?? null }, subject: body.subject, body: body.body, language: body.language ?? null });
      if (attachments.length) await storeAttachments(ctx, res.message.id, attachments);
      return res;
    });
    return { id: ticket.id, ref: formatTicketRef(ticket.id) };
  }

  @Get('t/:token')
  @ApiOperation({ operationId: 'portalTicket', summary: 'Ticket page opened from the e-mail link' })
  @TokenParam()
  @ZOk(PortalView)
  @ApiErrors(404, 410)
  async view(@Param('token') token: string) {
    const { ticketId } = await resolveAccessToken(this.prisma.client, token);
    return this.portal(ticketId);
  }

  @Post('t/:token/messages')
  @UseInterceptors(uploads)
  @ApiConsumes('multipart/form-data', 'application/json')
  @ApiOperation({ operationId: 'portalReply', summary: 'Customer reply from the ticket page (reopens a resolved ticket)' })
  @TokenParam()
  @multipartBody(CustomerReplySchema)
  @ZOk(MessageView, 201)
  @ApiErrors(404, 409, 410, 413)
  async reply(@Param('token') token: string, @Body(zp(CustomerReplySchema)) body: CustomerReplyInput, @UploadedFiles() uploaded?: Express.Multer.File[]) {
    const attachments = files(uploaded);
    const { ticketId } = await resolveAccessToken(this.prisma.client, token);
    const { message } = await this.fx.tx(async (ctx) => {
      const res = await customerWebReply(ctx, ticketId, body.body);
      if (attachments.length) await storeAttachments(ctx, res.message.id, attachments);
      return res;
    });
    const view = await this.portal(ticketId);
    return view.messages.find((m) => m.id === message.id)!;
  }

  @Get('t/:token/attachments/:id')
  @ApiOperation({ operationId: 'portalAttachment', summary: 'Download an attachment of a customer-visible message' })
  @TokenParam()
  @IdParam()
  @ApiErrors(404, 410)
  async attachment(@Param('token') token: string, @Param('id', IdPipe) id: number, @Res() res: Response) {
    const { ticketId } = await resolveAccessToken(this.prisma.client, token);
    const a = await this.prisma.client.attachment.findUnique({ where: { id }, include: { message: true, blob: true } });
    const m = a?.message;
    const visible = m && m.ticketId === ticketId && (m.kind === 'customer' || (m.kind === 'reply' && m.deliveryStatus === 'sent'));
    if (!a || !visible) throw new AppError('NOT_FOUND', 404, 'Вкладення не знайдено');
    sendFile(res, a.filename, a.contentType, a.blob.data);
  }

  @Get('surveys/:token')
  @ApiOperation({ operationId: 'getSurvey', summary: 'Satisfaction survey (valid 7 days; the rating can be changed meanwhile)' })
  @TokenParam()
  @ZOk(SurveyViewDto)
  @ApiErrors(404)
  async survey(@Param('token') token: string) {
    const s = await getSurvey(this.prisma.client, token);
    return { ticketRef: formatTicketRef(s.ticketId), rating: s.rating, comment: s.comment, expiresAt: s.expiresAt.toISOString(), expired: s.expired };
  }

  @Post('surveys/:token')
  @ApiOperation({ operationId: 'answerSurvey', summary: 'Rate the answer 1–5 with an optional comment' })
  @TokenParam()
  @ZBody(SurveyAnswerSchema)
  @ZOk(SurveyViewDto, 201)
  @ApiErrors(404, 410)
  async answer(@Param('token') token: string, @Body(zp(SurveyAnswerSchema)) body: SurveyAnswerInput) {
    const s = await answerSurvey(this.prisma.client, token, body.rating, body.comment ?? null);
    return { ticketRef: formatTicketRef(s.ticketId), rating: s.rating, comment: s.comment, expiresAt: s.expiresAt.toISOString(), expired: false };
  }

  /** What the customer may see: their messages and sent replies; never notes, scheduled/cancelled replies, staff ids. */
  private async portal(ticketId: number) {
    const db = this.prisma.client;
    const [t, messages, last, names] = await Promise.all([
      db.ticket.findUniqueOrThrow({ where: { id: ticketId }, include: { customer: true } }),
      db.message.findMany({
        where: { ticketId, OR: [{ kind: 'customer' }, { kind: 'reply', deliveryStatus: 'sent' }] },
        include: { attachments: true },
        orderBy: { id: 'asc' },
      }),
      db.ticketEvent.findFirst({ where: { ticketId, public: true }, orderBy: { id: 'desc' }, select: { id: true } }),
      this.names.all(),
    ]);
    return {
      ticket: { id: t.id, ref: formatTicketRef(t.id), subject: t.subject, status: t.status, createdAt: t.createdAt.toISOString(), closed: t.status === 'closed' },
      messages: messages.map((m) => {
        const v = presentMessage(m, names, t.customer.name);
        return { ...v, sendAt: null, author: { ...v.author, id: v.author.type === 'customer' ? v.author.id : null } };
      }),
      lastEventId: last?.id ?? 0,
    };
  }
}
