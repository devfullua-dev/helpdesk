import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import IORedis, { Redis } from 'ioredis';

/** Lazily created Redis connections (BullMQ producers, presence). */
@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly log = new Logger('redis');
  private conn: Redis | null = null;

  get client(): Redis {
    if (!this.conn) {
      this.conn = new IORedis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
        maxRetriesPerRequest: null,
        enableOfflineQueue: true,
        lazyConnect: false,
      });
      this.conn.on('error', (err) => this.log.warn(`redis: ${err.message}`));
    }
    return this.conn;
  }

  /** New connection (Socket.IO adapter needs dedicated pub/sub connections). */
  duplicate(): Redis {
    return this.client.duplicate();
  }

  async onModuleDestroy(): Promise<void> {
    await this.conn?.quit().catch(() => undefined);
  }
}
