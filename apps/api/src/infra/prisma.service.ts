import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { AppClock, createPrisma, PrismaClient } from '@helpdesk/core';

/** One Prisma client per process; connects lazily (OpenAPI generation runs without a database). */
@Injectable()
export class PrismaService implements OnModuleDestroy {
  readonly client: PrismaClient = createPrisma(process.env.DATABASE_URL ?? 'postgresql://localhost/none', Number(process.env.DB_POOL ?? 20));
  readonly clock = new AppClock(this.client);

  async onModuleDestroy(): Promise<void> {
    await this.client.$disconnect();
  }
}
