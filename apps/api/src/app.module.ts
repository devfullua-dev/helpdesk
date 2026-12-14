import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { AdminController } from './admin/admin.controller';
import { AccessService } from './auth/access.service';
import { AuthGuard } from './auth/auth.guard';
import { AuthService } from './auth/auth.service';
import { CustomerController } from './customer/customer.controller';
import { HealthController } from './health.controller';
import { ErrorFilter } from './http/error.filter';
import { EffectsService } from './infra/effects.service';
import { NamesService } from './infra/names.service';
import { PrismaService } from './infra/prisma.service';
import { QueuesService } from './infra/queues.service';
import { RealtimeHub } from './infra/realtime.hub';
import { RedisService } from './infra/redis.service';
import { LeadController } from './lead/lead.controller';
import { PresenceService } from './realtime/presence.service';
import { RealtimeGateway } from './realtime/realtime.gateway';
import { StaffController } from './staff/staff.controller';
import { ClockController } from './system/clock.controller';
import { InboundController } from './system/inbound.controller';
import { TicketsController } from './tickets/tickets.controller';
import { TicketsQuery } from './tickets/tickets.query';

@Module({
  controllers: [
    HealthController,
    StaffController,
    TicketsController,
    LeadController,
    AdminController,
    CustomerController,
    InboundController,
    ClockController,
  ],
  providers: [
    PrismaService,
    RedisService,
    QueuesService,
    RealtimeHub,
    EffectsService,
    NamesService,
    AuthService,
    AccessService,
    TicketsQuery,
    PresenceService,
    RealtimeGateway,
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_FILTER, useClass: ErrorFilter },
  ],
})
export class AppModule {}
