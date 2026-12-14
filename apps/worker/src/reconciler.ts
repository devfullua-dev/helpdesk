import { upcomingTimers } from '@helpdesk/core';
import { Runtime } from './runtime';

const log = (msg: string) => console.log(`[reconcile] ${msg}`);

/**
 * Restores BullMQ timers from Postgres. Runs at start-up and every RECONCILE_INTERVAL_MS: every SLA
 * instant, auto-close and reply release due within RECONCILE_HORIZON_MS is (re-)added with its
 * deterministic jobId. A job that still exists is left alone, so this never duplicates work; after a
 * FLUSHALL the timers are back within one interval and fire on time. (Anything already due is done
 * by the sweeper; handlers are idempotent either way.)
 */
export class Reconciler {
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(private readonly rt: Runtime) {}

  start(): void {
    const loop = async () => {
      if (this.stopped) return;
      try {
        await this.run();
      } catch (err) {
        log(`failed: ${(err as Error).message}`);
      }
      if (!this.stopped) this.timer = setTimeout(() => void loop(), this.rt.config.reconcileIntervalMs);
    };
    this.timer = setTimeout(() => void loop(), 1_000);
  }

  /** One pass; returns how many timers were checked. */
  async run(): Promise<number> {
    const specs = await upcomingTimers(this.rt.prisma, this.rt.config.reconcileHorizonMs);
    await this.rt.enqueue(specs);
    return specs.length;
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }
}
