import { Job, Worker } from 'bullmq';
import { canonicalJobKey, QueueName, recordJobFailure } from '@helpdesk/core';
import { Handlers } from './handlers';
import { ALL_QUEUES, Runtime } from './runtime';

const log = (msg: string) => console.log(`[worker] ${msg}`);

/**
 * One BullMQ Worker per queue. BullMQ hands a job to one worker at a time (lock + stalled check:
 * a job of a killed worker is re-run after `stalledIntervalMs`). A job that keeps failing is retried
 * with exponential backoff; when attempts run out it is written to job_failures for the admin page.
 */
export class Processors {
  private workers: Worker[] = [];

  constructor(private readonly rt: Runtime, private readonly handlers: Handlers) {}

  private async handle(queue: QueueName, job: Job<Record<string, number>>): Promise<unknown> {
    const d = job.data;
    switch (queue) {
      case 'inbound':
        return this.handlers.inbound(d.inboundId!);
      case 'outbound':
        return this.handlers.outbound(d.outboundId!);
      case 'release':
        return this.handlers.release(d.messageId!);
      case 'sla':
        return this.handlers.sla(d.ticketId!);
      case 'assign':
        return this.handlers.assign(d.teamId!);
      case 'autoclose':
        return this.handlers.autoclose(d.ticketId!);
    }
  }

  start(): void {
    for (const queue of ALL_QUEUES) {
      const worker = new Worker(queue, (job) => this.handle(queue, job), {
        connection: this.rt.redis.duplicate(),
        concurrency: this.rt.config.concurrency,
        stalledInterval: this.rt.config.stalledIntervalMs,
        maxStalledCount: 3,
        lockDuration: Math.max(30_000, this.rt.config.stalledIntervalMs * 2),
      });
      worker.on('failed', (job, err) => void this.failed(queue, job, err));
      worker.on('error', (err) => log(`${queue}: ${err.message}`));
      this.workers.push(worker);
    }
  }

  private async failed(queue: string, job: Job | undefined, err: Error): Promise<void> {
    if (!job) return;
    const attempts = job.opts.attempts ?? 1;
    if (job.attemptsMade < attempts) return; // BullMQ retries it with backoff
    log(`${queue} ${job.id} failed for good after ${job.attemptsMade} attempts: ${err.message}`);
    try {
      await recordJobFailure(this.rt.prisma, {
        queue,
        jobName: job.name,
        jobKey: canonicalJobKey(String(job.id)),
        payload: job.data,
        error: err.stack ?? err.message,
        attempts: job.attemptsMade,
      });
    } catch (e) {
      log(`cannot record failure: ${(e as Error).message}`);
    }
  }

  async close(): Promise<void> {
    await Promise.all(this.workers.map((w) => w.close().catch(() => undefined)));
    this.workers = [];
  }
}
