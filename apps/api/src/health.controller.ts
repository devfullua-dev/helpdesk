import { Controller, Get } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';

@ApiTags('system')
@Controller('health')
export class HealthController {
  @Get()
  @ApiOkResponse({ description: 'Process is up' })
  health(): { status: 'ok'; instance: string } {
    return { status: 'ok', instance: process.env.INSTANCE_ID ?? 'local' };
  }
}
