import { dueAutocloses, dueOutbound, dueReplies, dueSlaTickets, inTx, teamsWithQueue, unprocessedInbound } from '@helpdesk/core';
import { Handlers } from './handlers';
import { Runtime } from './runtime';

const log = (msg: string) => console.log(`[sweeper] ${msg}`);
const BATCH = 500;

async function pool<T>(items: T[], size: number, fn: (item: T) => Promise<unknown>): Promise<number> {
  let failed = 0;
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const item = items[next++]!;
        try {
          await fn(item);
        } catch (err) {
          failed++;
          log(`item failed: ${(err as Error).message}`);
        }
      }
    }),
  );
  return failed;
}

export interface SweepReport {
  inbound: number;
  replies: number;
  sla: number;
  autoclose: number;
  outbound: number;
  assigned: number;
}

/**
 * The safety net under BullMQ. Every few seconds it asks Postgres what is due *by the app clock* and
 * does it directly, with the same idempotent handlers:
 *   unprocessed inbound mail · replies past their undo window · SLA warnings/breaches ·
 *   auto-close · outbox mail due for (re)delivery · teams with a queue and free agents.
 * So a worker that was down for two hours, a `kill -9` mid-job, or FLUSHALL (all timers gone)
 * all end the same way: the next sweep catches up, and nothing fires twice because each handler
 * re-checks its condition under a lock or in a conditional UPDATE.
 */
export class Sweeper {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<SweepReport> | null = null;
  private stopped = false;

  constructor(private readonly rt: Runtime, private readonly handlers: Handlers) {}

  start(): void {
    const loop = async () => {
      if (this.stopped) return;
      try {
        const r = await this.sweep();
        const total = Object.values(r).reduce((a, b) => a + b, 0);
        if (total > 0) log(`${this.rt.config.instanceId}: ${JSON.stringify(r)}`);
      } catch (err) {
        log(`sweep failed: ${(err as Error).message}`);
      }
      if (!this.stopped) this.timer = setTimeout(() => void loop(), this.rt.config.sweepIntervalMs);
    };
    this.timer = setTimeout(() => void loop(), 500);
  }

  /** One full pass; loops over batches until a kind has nothing due (catch-up after downtime). */
  sweep(): Promise<SweepReport> {
    this.running ??= this.pass().finally(() => (this.running = null));
    return this.running;
  }

  private async drain(fetch: () => Promise<number[]>, run: (id: number) => Promise<unknown>): Promise<number> {
    let done = 0;
    for (let round = 0; round < 50; round++) {
      const ids = await fetch();
      if (ids.length === 0) break;
      const failed = await pool(ids, 8, run);
      done += ids.length - failed;
      if (ids.length < BATCH || failed === ids.length) break;
    }
    return done;
  }

  private async pass(): Promise<SweepReport> {
    const db = this.rt.prisma;
    const h = this.handlers;
    const report: SweepReport = { inbound: 0, replies: 0, sla: 0, autoclose: 0, outbound: 0, assigned: 0 };
    report.inbound = await this.drain(() => unprocessedInbound(db, BATCH), (id) => h.inbound(id));
    report.replies = await this.drain(async () => (await inTx(db, (ctx) => dueReplies(ctx, BATCH))).value, (id) => h.release(id));
    report.sla = await this.drain(() => dueSlaTickets(db, BATCH), (id) => h.sla(id));
    report.autoclose = await this.drain(() => dueAutocloses(db, BATCH), (id) => h.autoclose(id));
    report.outbound = await this.drain(async () => (await dueOutbound(db, BATCH)).map((r) => r.id), (id) => h.outbound(id));
    for (const teamId of await teamsWithQueue(db)) report.assigned += await h.assign(teamId);
    return report;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.running?.catch(() => undefined);
  }
}
