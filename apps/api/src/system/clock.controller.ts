import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { AppError, appNow, freezeClock, getClockOffset, setClockOffset } from '@helpdesk/core';
import { z } from 'zod';
import { Roles } from '../auth/decorators';
import { ClockView } from '../http/dto';
import { ApiErrors, component, ZBody, ZOk } from '../http/openapi';
import { zp } from '../http/zod.pipe';
import { PrismaService } from '../infra/prisma.service';

const ClockChange = component(
  'ClockChange',
  z
    .object({
      advanceMs: z.number().int().min(0).max(400 * 86_400_000).optional(),
      offsetMs: z.number().int().min(0).max(400 * 86_400_000).optional(),
      freezeAt: z.iso.datetime().nullable().optional(),
    })
    .refine((v) => v.advanceMs !== undefined || v.offsetMs !== undefined || v.freezeAt !== undefined, { message: 'Вкажіть advanceMs, offsetMs або freezeAt' }),
);

/**
 * Test clock (only with TEST_CLOCK=1): every rule compares against app_now() = now() + offset, so
 * "3 days later" is one call. The clock only moves forward; the worker's sweeper catches up.
 * Reading needs a staff session; moving it is admin-only, since it cannot be undone (SLA breach,
 * auto-close and link expiry all follow it). Off by default; the e2e stack turns it on.
 */
@ApiTags('system')
@Controller('test/clock')
export class ClockController {
  constructor(private readonly prisma: PrismaService) {}

  private enabled(): void {
    if (process.env.TEST_CLOCK !== '1') throw new AppError('NOT_FOUND', 404, 'Тестовий годинник вимкнено');
  }

  private async view() {
    const db = this.prisma.client;
    const [now, offsetMs, row] = await Promise.all([appNow(db), getClockOffset(db), db.appSetting.findUnique({ where: { key: 'clock' } })]);
    const frozen = Boolean((row?.value as { frozenAt?: string | null } | null)?.frozenAt);
    return { now: now.toISOString(), offsetMs, frozen };
  }

  @Get()
  @ApiOperation({ operationId: 'getClock', summary: 'Application clock' })
  @ZOk(ClockView)
  @ApiErrors(401, 404)
  get() {
    this.enabled();
    return this.view();
  }

  @Post()
  @HttpCode(200)
  @ApiOperation({ operationId: 'setClock', summary: 'Move the application clock forward (tests and demos)' })
  @ZBody(ClockChange)
  @ZOk(ClockView)
  @ApiErrors(401, 403, 404)
  @Roles('admin')
  async set(@Body(zp(ClockChange)) body: z.infer<typeof ClockChange>) {
    this.enabled();
    const db = this.prisma.client;
    if (body.freezeAt !== undefined) await freezeClock(db, body.freezeAt === null ? null : new Date(body.freezeAt));
    if (body.offsetMs !== undefined) await setClockOffset(db, body.offsetMs);
    if (body.advanceMs !== undefined) await setClockOffset(db, (await getClockOffset(db)) + body.advanceMs);
    this.prisma.clock.invalidate();
    return this.view();
  }
}
