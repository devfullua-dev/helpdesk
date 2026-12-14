import { Emitter } from '@socket.io/redis-emitter';
import { Queue } from 'bullmq';
import IORedis, { Redis } from 'ioredis';
import nodemailer, { Transporter } from 'nodemailer';
import { AppClock, createPrisma, Effects, emissionsFromEffects, jobOptions, jobsFromEffects, JobSpec, PrismaClient, QueueName, QUEUES } from '@helpdesk/core';

export interface WorkerConfig {
  databaseUrl: string;
  redisUrl: string;
  smtpHost: string;
  smtpPort: number;
  instanceId: string;
  sweepIntervalMs: number;
  /** How often timers are restored from Postgres into BullMQ, and how far ahead. */
  reconcileIntervalMs: number;
  reconcileHorizonMs: number;
  concurrency: number;
  /** BullMQ: a job whose worker died is re-run after this long (stalled check) */
  stalledIntervalMs: number;
  dbPool: number;
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  return {
    databaseUrl: env.DATABASE_URL ?? 'postgresql://localhost/helpdesk',
    redisUrl: env.REDIS_URL ?? 'redis://localhost:6379',
    smtpHost: env.SMTP_HOST ?? 'localhost',
    smtpPort: Number(env.SMTP_PORT ?? 2525),
    instanceId: env.INSTANCE_ID ?? `worker-${process.pid}`,
    sweepIntervalMs: Number(env.SWEEP_INTERVAL_MS ?? 10_000),
    reconcileIntervalMs: Number(env.RECONCILE_INTERVAL_MS ?? 60_000),
    reconcileHorizonMs: Number(env.RECONCILE_HORIZON_MS ?? 15 * 60_000),
    concurrency: Number(env.WORKER_CONCURRENCY ?? 8),
    stalledIntervalMs: Number(env.STALLED_INTERVAL_MS ?? 15_000),
    dbPool: Number(env.DB_POOL ?? 20),
  };
}

const log = (msg: string) => console.log(`[worker] ${msg}`);

/**
 * Everything a worker process talks to: Postgres (truth), Redis (queues + socket emitter), SMTP.
 * Effects of a committed transaction are published here exactly like in the api: socket events go
 * through the Redis emitter to both api copies, follow-up jobs get deterministic ids.
 */
export class Runtime {
  readonly prisma: PrismaClient;
  readonly redis: Redis;
  readonly clock: AppClock;
  readonly smtp: Transporter;
  private readonly emitter: Emitter;
  private readonly queues = new Map<QueueName, Queue>();

  constructor(readonly config: WorkerConfig) {
    this.prisma = createPrisma(config.databaseUrl, config.dbPool);
    this.clock = new AppClock(this.prisma);
    this.redis = new IORedis(config.redisUrl, { maxRetriesPerRequest: null });
    this.redis.on('error', (err) => log(`redis: ${err.message}`));
    this.emitter = new Emitter(this.redis);
    this.smtp = nodemailer.createTransport({
      host: config.smtpHost,
      port: config.smtpPort,
      secure: false,
      ignoreTLS: true,
      pool: true,
      maxConnections: 4,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
    });
  }

  queue(name: QueueName): Queue {
    let q = this.queues.get(name);
    if (!q) {
      q = new Queue(name, { connection: this.redis });
      q.on('error', (err) => log(`queue ${name}: ${err.message}`));
      this.queues.set(name, q);
    }
    return q;
  }

  /** Never throws: a lost job is found again by the sweeper. */
  async enqueue(specs: JobSpec[]): Promise<void> {
    if (specs.length === 0) return;
    const now = await this.clock.now();
    await Promise.all(
      specs.map(async (s) => {
        const delay = s.runAt ? Math.max(0, s.runAt.getTime() - now) : 0;
        try {
          await this.queue(s.queue).add(s.name, s.data, { ...jobOptions(), jobId: s.jobId, delay });
        } catch (err) {
          log(`enqueue ${s.jobId} failed: ${(err as Error).message}`);
        }
      }),
    );
  }

  async publish(effects: Effects): Promise<void> {
    try {
      for (const e of emissionsFromEffects(effects)) this.emitter.to(e.rooms).emit(e.event, e.payload);
    } catch (err) {
      log(`emit failed: ${(err as Error).message}`);
    }
    await this.enqueue(jobsFromEffects(effects));
  }

  async close(): Promise<void> {
    await Promise.all([...this.queues.values()].map((q) => q.close().catch(() => undefined)));
    this.smtp.close();
    await this.redis.quit().catch(() => undefined);
    await this.prisma.$disconnect();
  }
}

export const ALL_QUEUES = Object.values(QUEUES);
