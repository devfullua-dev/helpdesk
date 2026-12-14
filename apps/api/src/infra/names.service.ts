import { Injectable } from '@nestjs/common';
import { PrismaService } from './prisma.service';

/** Staff names for messages/events (80 users: cached briefly per process). */
@Injectable()
export class NamesService {
  private cache = new Map<number, string>();
  private loadedAt = 0;

  constructor(private readonly prisma: PrismaService) {}

  async all(): Promise<Map<number, string>> {
    if (Date.now() - this.loadedAt > 30_000) {
      const users = await this.prisma.client.user.findMany({ select: { id: true, name: true } });
      this.cache = new Map(users.map((u) => [u.id, u.name]));
      this.loadedAt = Date.now();
    }
    return this.cache;
  }
}
