import { ChildProcess, spawn } from 'node:child_process';
import { join } from 'node:path';
import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { createPrisma, Effects, freezeClock, jobOptions, jobsFromEffects, JobSpec, Prisma, PrismaClient, setClockOffset } from '@helpdesk/core';
import { SMTPServer } from 'smtp-server';
import { AddressInfo } from 'node:net';
import { Chaos } from '../../mailstub/src/chaos';
import { createSmtpServer } from '../../mailstub/src/smtp';
import { MailStore } from '../../mailstub/src/store';
import { Handlers } from '../src/handlers';
import { Processors } from '../src/processors';
import { configFromEnv, Runtime, WorkerConfig } from '../src/runtime';
import { Sweeper } from '../src/sweeper';

export const db: PrismaClient = createPrisma(process.env.DATABASE_URL, 10);
export const redis = new IORedis(process.env.REDIS_URL!, { maxRetriesPerRequest: null });

export async function resetAll(opts: { frozenAt?: Date | null } = {}): Promise<void> {
  const tables = await db.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await db.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);
  await setClockOffset(db, 0);
  await freezeClock(db, opts.frozenAt === undefined ? new Date('2027-01-18T10:00:00Z') : opts.frozenAt);
  await redis.flushdb();
}

const ALWAYS = Array.from({ length: 7 }, () => [{ start: '00:00', end: '24:00' }]);

export async function makeTeam(name = 'Support') {
  return db.team.create({ data: { name, timezone: 'Europe/Kyiv', weekly: ALWAYS as unknown as Prisma.InputJsonValue, dayLengthMinutes: 480 } });
}

export async function makeAgents(teamId: number, n: number, max = 20) {
  const out = [];
  for (let i = 1; i <= n; i++) {
    out.push(
      await db.user.create({
        data: { email: `a${i}@helpdesk.test`, name: `Agent ${i}`, role: 'agent', passwordHash: 'x', maxOpenTickets: max, onShift: true, languages: ['uk', 'en'], teams: { create: [{ teamId }] } },
      }),
    );
  }
  return out;
}

export async function routeAllTo(teamId: number, priority: 'urgent' | 'high' | 'normal' | 'low' = 'normal') {
  for (const [i, language] of ['uk', 'en', 'pl', 'ru'].entries()) {
    await db.routingRule.create({ data: { name: `all-${language}`, position: i, language, teamId, priority } });
  }
}

/** Producer side, as the api does it. */
const queues = new Map<string, Queue>();
export async function enqueue(specs: JobSpec[]): Promise<void> {
  for (const s of specs) {
    let q = queues.get(s.queue);
    if (!q) queues.set(s.queue, (q = new Queue(s.queue, { connection: redis })));
    await q.add(s.name, s.data, { ...jobOptions(), jobId: s.jobId, delay: s.runAt ? Math.max(0, s.runAt.getTime() - Date.now()) : 0 });
  }
}
export const enqueueEffects = (e: Effects) => enqueue(jobsFromEffects(e));

export async function closeShared(): Promise<void> {
  await Promise.all([...queues.values()].map((q) => q.close()));
  queues.clear();
  await redis.quit();
  await db.$disconnect();
}

// ---------- SMTP stub (the mail stub's own server, with chaos)

export interface Stub {
  store: MailStore;
  chaos: Chaos;
  port: number;
  close(): Promise<void>;
}

export async function startStub(chaos = false): Promise<Stub> {
  const store = new MailStore();
  const c = new Chaos(chaos);
  const server = createSmtpServer(store, c, () => undefined);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { store, chaos: c, port: (server.server.address() as AddressInfo).port, close: () => new Promise((r) => server.close(() => r())) };
}

/** An SMTP server that rejects every recipient permanently (550). */
export async function startRejectingSmtp(): Promise<{ port: number; close(): Promise<void> }> {
  const server = new SMTPServer({
    authOptional: true,
    disabledCommands: ['STARTTLS'],
    logger: false,
    onRcptTo(_a, _s, cb) {
      cb(Object.assign(new Error('Mailbox unavailable'), { responseCode: 550 }));
    },
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { port: (server.server.address() as AddressInfo).port, close: () => new Promise((r) => server.close(() => r())) };
}

// ---------- workers

export interface InProcessWorker {
  rt: Runtime;
  handlers: Handlers;
  sweeper: Sweeper;
  stop(): Promise<void>;
}

/** A worker inside the test process (for precise control); `queues: false` = sweeper only. */
export function startInProcess(smtpPort: number, opts: Partial<WorkerConfig> & { queues?: boolean; sweep?: boolean } = {}): InProcessWorker {
  const rt = new Runtime({ ...configFromEnv(), smtpHost: '127.0.0.1', smtpPort, sweepIntervalMs: 300, stalledIntervalMs: 2_000, concurrency: 8, dbPool: 10, ...opts });
  const handlers = new Handlers(rt);
  const processors = new Processors(rt, handlers);
  const sweeper = new Sweeper(rt, handlers);
  if (opts.queues !== false) processors.start();
  if (opts.sweep !== false) sweeper.start();
  return {
    rt,
    handlers,
    sweeper,
    stop: async () => {
      await sweeper.stop();
      await processors.close();
      await rt.close();
    },
  };
}

/** A real worker process (`node dist/main.js`), so it can be killed with SIGKILL. */
export function spawnWorker(id: string, smtpPort: number): ChildProcess {
  const child = spawn(process.execPath, [join(__dirname, '..', 'dist', 'main.js')], {
    env: {
      ...process.env,
      INSTANCE_ID: id,
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(smtpPort),
      SWEEP_INTERVAL_MS: '1000',
      STALLED_INTERVAL_MS: '2000',
      WORKER_CONCURRENCY: '8',
      DB_POOL: '10',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout!.on('data', () => undefined);
  child.stderr!.on('data', (d: Buffer) => process.stderr.write(`[${id}] ${d}`));
  return child;
}

export async function until(cond: () => Promise<boolean> | boolean, ms: number, step = 200): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    if (await cond()) return;
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, step));
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
