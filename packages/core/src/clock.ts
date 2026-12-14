import { PrismaClient } from '@prisma/client';

/**
 * Process-local view of app_now() for scheduling delays (BullMQ needs a delay in real ms).
 * The skew between app_now() and Date.now() is re-read every few seconds; if it is stale, a job
 * fires a bit early (the handler finds nothing due and the sweeper takes over) or late (sweeper).
 */
export class AppClock {
  private skewMs = 0;
  private readAt = 0;

  constructor(private readonly prisma: PrismaClient, private readonly ttlMs = 3_000) {}

  async now(): Promise<number> {
    if (Date.now() - this.readAt > this.ttlMs) {
      try {
        const [row] = await this.prisma.$queryRaw<{ ms: number }[]>`SELECT (extract(epoch FROM app_now()) * 1000)::float8 AS ms`;
        this.skewMs = Number(row!.ms) - Date.now();
        this.readAt = Date.now();
      } catch {
        // keep the last known skew
      }
    }
    return Date.now() + this.skewMs;
  }

  invalidate(): void {
    this.readAt = 0;
  }
}
