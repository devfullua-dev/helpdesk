import { Injectable, Logger } from '@nestjs/common';
import { Effects, emissionsFromEffects, inTx, jobsFromEffects, Ctx } from '@helpdesk/core';
import { QueuesService } from './queues.service';
import { PrismaService } from './prisma.service';
import { RealtimeHub } from './realtime.hub';

/** Runs a domain operation in a transaction, then its effects: socket events and background jobs. */
@Injectable()
export class EffectsService {
  private readonly log = new Logger('effects');

  constructor(private readonly prisma: PrismaService, private readonly queues: QueuesService, private readonly hub: RealtimeHub) {}

  async tx<T>(fn: (ctx: Ctx) => Promise<T>): Promise<T> {
    const { value, effects } = await inTx(this.prisma.client, fn);
    await this.run(effects);
    return value;
  }

  async run(effects: Effects): Promise<void> {
    try {
      for (const e of emissionsFromEffects(effects)) this.hub.emit(e.rooms, e.event, e.payload);
    } catch (err) {
      this.log.warn(`emit failed: ${(err as Error).message}`);
    }
    await this.queues.add(jobsFromEffects(effects));
  }
}
