import { Body, Controller, Headers, HttpCode, Post } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AppError, ingestInbound, jobs } from '@helpdesk/core';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { Public } from '../auth/decorators';
import { ApiErrors, component, ZBody, ZOk } from '../http/openapi';
import { zp } from '../http/zod.pipe';
import { QueuesService } from '../infra/queues.service';
import { PrismaService } from '../infra/prisma.service';

export const InboundEmailSchema = component(
  'InboundEmail',
  z.object({
    messageId: z.string().max(998).nullish(),
    from: z.email('Некоректна адреса відправника').max(320),
    fromName: z.string().max(200).nullish(),
    to: z.string().max(320),
    subject: z.string().max(2_000).default(''),
    inReplyTo: z.string().max(998).nullish(),
    references: z.array(z.string().max(998)).max(100).default([]),
    headers: z.record(z.string(), z.string().max(10_000)).default({}),
    text: z.string().max(1_000_000).default(''),
    attachments: z
      .array(z.object({ filename: z.string().max(255), contentType: z.string().max(200), content: z.string().describe('base64') }))
      .max(20)
      .default([]),
  }),
);

const InboundAccepted = component('InboundAccepted', z.object({ id: z.number().int(), duplicate: z.boolean() }));

function sameSecret(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Inbound mail from the mail gateway (here: the stub). Stored first — the UNIQUE dedupe key turns a
 * second delivery, even a simultaneous one on the other api copy, into `duplicate: true` — then
 * processed by the worker (a job, with the sweeper as a fallback).
 */
@ApiTags('system')
@Public()
@Controller('inbound')
export class InboundController {
  constructor(private readonly prisma: PrismaService, private readonly queues: QueuesService) {}

  @Post('email')
  @HttpCode(202)
  @ApiOperation({ operationId: 'inboundEmail', summary: 'Accept an inbound e-mail (idempotent by Message-ID / content)' })
  @ApiHeader({ name: 'x-inbound-secret', required: true })
  @ZBody(InboundEmailSchema)
  @ZOk(InboundAccepted, 202)
  @ApiErrors(401, 413)
  async email(@Headers('x-inbound-secret') secret: string | undefined, @Body(zp(InboundEmailSchema)) body: z.infer<typeof InboundEmailSchema>) {
    if (!sameSecret(secret, process.env.INBOUND_SECRET ?? 'change-me')) throw new AppError('UNAUTHENTICATED', 401, 'Невірний секрет шлюзу');
    const res = await ingestInbound(this.prisma.client, body);
    if (!res.duplicate) await this.queues.add([jobs.processInbound(res.id)]);
    return res;
  }
}
