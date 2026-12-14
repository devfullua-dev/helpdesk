import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import { jobOptions, JobSpec, QueueName } from '@helpdesk/core';
import { PrismaService } from './prisma.service';
import { RedisService } from './redis.service';

/**
 * BullMQ producers. Enqueueing never fails a request: the database already holds the fact, the
 * worker's sweeper finds it if the job is lost (Redis down, FLUSHALL). Jobs only make it faster.
 */
@Injectable()
export class QueuesService implements OnModuleDestroy {
  private readonly log = new Logger('queues');
  private readonly queues = new Map<QueueName, Queue>();

  constructor(private readonly redis: RedisService, private readonly prisma: PrismaService) {}

  private queue(name: QueueName): Queue {
    let q = this.queues.get(name);
    if (!q) {
      q = new Queue(name, { connection: this.redis.client });
      q.on('error', (err) => this.log.warn(`${name}: ${err.message}`));
      this.queues.set(name, q);
    }
    return q;
  }

  async add(specs: JobSpec[]): Promise<void> {
    if (specs.length === 0) return;
    const now = await this.prisma.clock.now();
    await Promise.all(
      specs.map(async (s) => {
        const delay = s.runAt ? Math.max(0, s.runAt.getTime() - now) : 0;
        try {
          await withTimeout(this.queue(s.queue).add(s.name, s.data, { ...jobOptions(), jobId: s.jobId, delay }), 2_000);
        } catch (err) {
          this.log.warn(`enqueue ${s.jobId} failed (the sweeper will pick it up): ${(err as Error).message}`);
        }
      }),
    );
  }

  /**
   * Best-effort removal of a job that is no longer needed (e.g. the release of a cancelled reply).
   * Correctness never depends on it: the handler re-checks the state in the database.
   */
  async remove(queue: QueueName, jobId: string): Promise<void> {
    try {
      await withTimeout(this.queue(queue).remove(jobId), 2_000);
    } catch (err) {
      this.log.warn(`remove ${jobId} failed: ${(err as Error).message}`);
    }
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all([...this.queues.values()].map((q) => q.close().catch(() => undefined)));
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);
}
