import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { Public } from './auth/decorators';
import { component, ZOk } from './http/openapi';

const Health = component('Health', z.object({ status: z.literal('ok'), instance: z.string() }));

@ApiTags('system')
@Public()
@Controller('health')
export class HealthController {
  @Get()
  @ApiOperation({ operationId: 'health', summary: 'Process is up (answers which api copy served the request)' })
  @ZOk(Health)
  health() {
    return { status: 'ok' as const, instance: process.env.INSTANCE_ID ?? 'local' };
  }
}
