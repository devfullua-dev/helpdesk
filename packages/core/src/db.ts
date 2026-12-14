import { Prisma, PrismaClient } from '@prisma/client';
import { Effects, newEffects } from './effects';

export type Tx = Prisma.TransactionClient;

/** Everything a domain operation needs: the transaction, the app clock frozen at its start, effects. */
export interface Ctx {
  tx: Tx;
  /** app_now() at the start of the transaction */
  now: Date;
  effects: Effects;
}

export function createPrisma(url = process.env.DATABASE_URL, poolSize?: number): PrismaClient {
  if (!url) throw new Error('DATABASE_URL is not set');
  const u = new URL(url);
  if (poolSize) u.searchParams.set('connection_limit', String(poolSize));
  if (!u.searchParams.has('pool_timeout')) u.searchParams.set('pool_timeout', '30');
  return new PrismaClient({ datasources: { db: { url: u.toString() } } });
}

/** SQLSTATE of a failed query, if Prisma exposes one. */
export function pgCode(err: unknown): string | undefined {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2034') return '40001';
    const meta = err.meta as { code?: string } | undefined;
    if (meta?.code) return meta.code;
    const m = /Code: `(\w{5})`/.exec(err.message) ?? /SqlState\((?:E)?(\w{5})\)/.exec(err.message);
    if (m) return m[1];
    if (err.code === 'P2002') return '23505';
  }
  if (err instanceof Error) {
    const m = /\b(40001|40P01|23505|23514|55P03)\b/.exec(err.message);
    if (m) return m[1];
  }
  return undefined;
}

export function isConstraintError(err: unknown, constraint: string): boolean {
  return err instanceof Error && err.message.includes(constraint);
}

const RETRYABLE = new Set(['40001', '40P01']);

/**
 * Runs `fn` in a transaction with the app clock, retrying deadlocks / serialization failures.
 * Effects are returned only for the attempt that committed.
 */
export async function inTx<T>(
  prisma: PrismaClient,
  fn: (ctx: Ctx) => Promise<T>,
  opts: { timeoutMs?: number; attempts?: number } = {},
): Promise<{ value: T; effects: Effects }> {
  const attempts = opts.attempts ?? 6;
  for (let attempt = 1; ; attempt++) {
    const effects = newEffects();
    try {
      const value = await prisma.$transaction(
        async (tx) => {
          const [row] = await tx.$queryRaw<{ now: Date }[]>`SELECT app_now() AS now`;
          return fn({ tx, now: row!.now, effects });
        },
        { maxWait: 30_000, timeout: opts.timeoutMs ?? 30_000 },
      );
      return { value, effects };
    } catch (err) {
      const code = pgCode(err);
      if (code && RETRYABLE.has(code) && attempt < attempts) {
        await new Promise((r) => setTimeout(r, 10 * attempt + Math.random() * 40));
        continue;
      }
      throw err;
    }
  }
}

export async function appNow(prisma: PrismaClient | Tx): Promise<Date> {
  const [row] = await prisma.$queryRaw<{ now: Date }[]>`SELECT app_now() AS now`;
  return row!.now;
}

/** Test clock: shifts app_now() for every process sharing the database. */
export async function setClockOffset(prisma: PrismaClient, offsetMs: number): Promise<void> {
  await prisma.$executeRaw`
    INSERT INTO app_settings (key, value) VALUES ('clock', jsonb_build_object('offsetMs', ${offsetMs}::float8))
    ON CONFLICT (key) DO UPDATE SET value = app_settings.value || EXCLUDED.value`;
}

/** Test clock: stop real time at `at` (null → run again). The offset still applies on top. */
export async function freezeClock(prisma: PrismaClient, at: Date | null): Promise<void> {
  await prisma.$executeRaw`
    INSERT INTO app_settings (key, value) VALUES ('clock', jsonb_build_object('offsetMs', 0))
    ON CONFLICT (key) DO NOTHING`;
  if (at) {
    await prisma.$executeRaw`UPDATE app_settings SET value = value || jsonb_build_object('frozenAt', ${at.toISOString()}::text) WHERE key = 'clock'`;
  } else {
    await prisma.$executeRaw`UPDATE app_settings SET value = value - 'frozenAt' WHERE key = 'clock'`;
  }
}

export async function getClockOffset(prisma: PrismaClient): Promise<number> {
  const row = await prisma.appSetting.findUnique({ where: { key: 'clock' } });
  return Number((row?.value as { offsetMs?: number } | null)?.offsetMs ?? 0);
}
