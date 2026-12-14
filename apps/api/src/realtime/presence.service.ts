import { Injectable } from '@nestjs/common';
import { RedisService } from '../infra/redis.service';

export interface Viewer {
  userId: number;
  name: string;
  typing: boolean;
}

/** How long a viewer stays listed without a heartbeat (client beats every 8 s). */
export const PRESENCE_TTL_MS = Number(process.env.PRESENCE_TTL_MS ?? 20_000);

/**
 * "Who is looking / typing" per ticket, shared by both api copies through Redis:
 *   zset presence:{ticket}       member = socket id, score = last heartbeat (ms)
 *   hash presence:{ticket}:info  socket id → {userId, name, typing}
 * A closed tab disconnects and is removed at once; a crashed api copy's sockets fall out after the TTL.
 * Losing Redis only empties the list until the next heartbeats.
 */
@Injectable()
export class PresenceService {
  constructor(private readonly redis: RedisService) {}

  private keys(ticketId: number) {
    return { z: `presence:${ticketId}`, h: `presence:${ticketId}:info` };
  }

  async beat(ticketId: number, socketId: string, viewer: Viewer): Promise<void> {
    const { z, h } = this.keys(ticketId);
    await this.redis.client
      .multi()
      .zadd(z, Date.now(), socketId)
      .hset(h, socketId, JSON.stringify(viewer))
      .pexpire(z, PRESENCE_TTL_MS * 3)
      .pexpire(h, PRESENCE_TTL_MS * 3)
      .exec();
  }

  async leave(ticketId: number, socketId: string): Promise<void> {
    const { z, h } = this.keys(ticketId);
    await this.redis.client.multi().zrem(z, socketId).hdel(h, socketId).exec();
  }

  /** Live viewers, one entry per user (typing if any of their tabs is typing). */
  async list(ticketId: number): Promise<Viewer[]> {
    const { z, h } = this.keys(ticketId);
    const cutoff = Date.now() - PRESENCE_TTL_MS;
    const stale = await this.redis.client.zrangebyscore(z, '-inf', `(${cutoff}`);
    if (stale.length) await this.redis.client.multi().zrem(z, ...stale).hdel(h, ...stale).exec();
    const live = await this.redis.client.zrangebyscore(z, cutoff, '+inf');
    if (live.length === 0) return [];
    const infos = await this.redis.client.hmget(h, ...live);
    const byUser = new Map<number, Viewer>();
    for (const raw of infos) {
      if (!raw) continue;
      const v = JSON.parse(raw) as Viewer;
      const prev = byUser.get(v.userId);
      byUser.set(v.userId, { ...v, typing: v.typing || Boolean(prev?.typing) });
    }
    return [...byUser.values()].sort((a, b) => a.userId - b.userId);
  }
}
