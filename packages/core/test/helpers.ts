import { Prisma, PrismaClient, Ticket } from '@prisma/client';
import { TimeRange } from '@helpdesk/shared';
import { createPrisma, Ctx, freezeClock, getClockOffset, inTx, setClockOffset } from '../src/db';
import { Effects } from '../src/effects';
import { assignQueued } from '../src/assignment';
import { createTicket } from '../src/tickets/service';

export const H = 3_600_000;
export const MIN = 60_000;

/** Separate clients = separate connection pools, like separate api/worker processes. */
export function clients(n: number, pool = 10): PrismaClient[] {
  return Array.from({ length: n }, () => createPrisma(process.env.DATABASE_URL, pool));
}

export async function resetDb(prisma: PrismaClient): Promise<void> {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);
  await setClockOffset(prisma, 0);
  // frozen: tests move time explicitly, to the millisecond
  await freezeClock(prisma, new Date('2027-01-18T10:00:00Z'));
}

export async function advanceClock(prisma: PrismaClient, ms: number): Promise<void> {
  await setClockOffset(prisma, (await getClockOffset(prisma)) + ms);
}

const allDay: TimeRange[] = [{ start: '00:00', end: '24:00' }];
/** Round-the-clock team: SLA arithmetic in tests does not depend on when the tests run. */
export const ALWAYS: TimeRange[][] = Array.from({ length: 7 }, () => allDay);

export async function makeTeam(prisma: PrismaClient, name: string, opts: { weekly?: TimeRange[][]; timezone?: string; language?: string } = {}) {
  return prisma.team.create({
    data: {
      name,
      timezone: opts.timezone ?? 'Europe/Kyiv',
      weekly: (opts.weekly ?? ALWAYS) as unknown as Prisma.InputJsonValue,
      defaultLanguage: opts.language ?? 'uk',
      dayLengthMinutes: 480,
    },
  });
}

export async function makeAgent(
  prisma: PrismaClient,
  email: string,
  teamIds: number[],
  opts: { max?: number; languages?: string[]; onShift?: boolean; role?: 'agent' | 'lead' | 'admin' } = {},
) {
  const user = await prisma.user.create({
    data: {
      email,
      name: email,
      role: opts.role ?? 'agent',
      passwordHash: 'x',
      maxOpenTickets: opts.max ?? 20,
      languages: opts.languages ?? ['uk'],
      onShift: opts.onShift ?? true,
    },
  });
  for (const teamId of teamIds) await prisma.teamMember.create({ data: { teamId, userId: user.id } });
  return user;
}

/** Routes everything to one team (rule on language) so tests control the target. */
export async function routeAllTo(prisma: PrismaClient, teamId: number, priority: 'urgent' | 'high' | 'normal' | 'low' = 'normal') {
  await prisma.routingRule.deleteMany({});
  for (const [i, language] of ['uk', 'en', 'pl', 'ru'].entries()) {
    await prisma.routingRule.create({ data: { name: `all-${language}`, position: i, language, teamId, priority } });
  }
}

export async function newTicket(
  prisma: PrismaClient,
  email = 'client@example.com',
  body = 'Добрий день, не працює оплата',
): Promise<{ ticket: Ticket; effects: Effects }> {
  const { value, effects } = await inTx(prisma, (ctx) =>
    createTicket(ctx, { customer: { email }, subject: 'Питання', body, channel: 'web', language: 'uk' }),
  );
  return { ticket: value.ticket, effects };
}

export async function run<T>(prisma: PrismaClient, fn: (ctx: Ctx) => Promise<T>): Promise<T> {
  return (await inTx(prisma, fn)).value;
}

export async function drain(prisma: PrismaClient, teamId: number): Promise<number> {
  return (await assignQueued(prisma, teamId)).assigned;
}

export async function activeLoad(prisma: PrismaClient): Promise<Map<number, number>> {
  const rows = await prisma.$queryRaw<{ id: number; n: number }[]>`
    SELECT u.id, count(t.id)::int AS n FROM users u
    LEFT JOIN tickets t ON t.assignee_id = u.id AND t.status IN ('new', 'open', 'waiting_customer', 'on_hold')
    GROUP BY u.id`;
  return new Map(rows.map((r) => [r.id, r.n]));
}

export async function expectCountersConsistent(prisma: PrismaClient): Promise<void> {
  const rows = await prisma.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM users u
    WHERE open_count <> (SELECT count(*) FROM tickets t WHERE t.assignee_id = u.id AND t.status IN ('new','open','waiting_customer','on_hold'))`;
  if (rows[0]!.n !== 0) throw new Error(`${rows[0]!.n} users have open_count out of sync`);
}

export async function rejects(p: Promise<unknown>): Promise<{ code?: string; message: string }> {
  try {
    await p;
  } catch (err) {
    return err as { code?: string; message: string };
  }
  throw new Error('expected a rejection');
}
