import { INestApplication } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import type { Server, ServerOptions } from 'socket.io';
import { RedisService } from './redis.service';

/** Socket.IO with the Redis adapter: a broadcast on one api copy reaches sockets on the other. */
export class RedisIoAdapter extends IoAdapter {
  private readonly redis: RedisService;

  constructor(app: INestApplication) {
    super(app);
    this.redis = app.get(RedisService);
  }

  override createIOServer(port: number, options?: ServerOptions): Server {
    const server = super.createIOServer(port, options) as Server;
    const pub = this.redis.duplicate();
    const sub = this.redis.duplicate();
    server.adapter(createAdapter(pub, sub, { requestsTimeout: 3_000 }));
    return server;
  }
}
