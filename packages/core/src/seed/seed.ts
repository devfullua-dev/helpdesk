import { Prisma, PrismaClient, TicketStatus, Priority } from '@prisma/client';
import { computeSla } from '@helpdesk/shared';
import { createPrisma, Tx } from '../db';
import { hashPassword } from '../crypto';
import { nextInstants, teamCalendar } from '../tickets/core';
import { FIRST_NAMES, LAST_NAMES, phrases, SUBJECTS, TEAM_LANGUAGES, TEAMS } from './data';

/**
 * Idempotent seed. Everything runs in ONE transaction: either the whole data set is there (and the
 * `seed` marker row with it) or nothing is — a container killed half-way simply seeds again.
 *
 * full:  4 teams in 2 zones, 80 agents (+4 leads, 1 admin), 200 000 customers,
 *        500 000 tickets / ~3 000 000 messages over 2 years, ~2 000 active tickets with running SLA
 *        clocks; ~30 urgent ones breach their first-response deadline within 10 minutes of start.
 * small: same teams and staff, 2 000 customers, 5 000 tickets, ~200 active (CI, e2e).
 */

export const SEED_PASSWORD = 'password123';

interface Scale {
  customers: number;
  tickets: number;
  active: number;
  breachSoon: number;
  resolvedRecent: number;
}

const SCALES: Record<string, Scale> = {
  full: { customers: 200_000, tickets: 500_000, active: 2_000, breachSoon: 30, resolvedRecent: 100 },
  small: { customers: 2_000, tickets: 5_000, active: 200, breachSoon: 10, resolvedRecent: 20 },
};

const log = (msg: string) => console.log(`[seed] ${new Date().toISOString().slice(11, 19)} ${msg}`);

export async function isSeeded(prisma: PrismaClient): Promise<boolean> {
  return (await prisma.appSetting.findUnique({ where: { key: 'seed' } })) !== null;
}

export async function seed(prisma: PrismaClient, scaleName = process.env.SEED_SCALE ?? 'full'): Promise<void> {
  const scale = SCALES[scaleName];
  if (!scale) throw new Error(`Unknown SEED_SCALE ${scaleName}`);
  if (await isSeeded(prisma)) {
    log('already seeded, skipping');
    return;
  }
  const passwordHash = await hashPassword(SEED_PASSWORD);
  const started = Date.now();
  await prisma.$transaction(
    async (tx) => {
      // concurrent bootstraps (should not happen, but): the second waits and then sees the marker
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(7002)`;
      if (await tx.appSetting.findUnique({ where: { key: 'seed' } })) return;
      await tx.$executeRawUnsafe(`SET LOCAL synchronous_commit = off`);
      await tx.$executeRawUnsafe(`SET LOCAL work_mem = '256MB'`);
      await tx.$executeRawUnsafe(`SET LOCAL maintenance_work_mem = '512MB'`);

      const teamIds = await seedTeams(tx);
      await seedStaff(tx, teamIds, passwordHash);
      await seedRouting(tx, teamIds);
      log(`customers: ${scale.customers}`);
      await seedCustomers(tx, scale.customers);
      log(`history: ${scale.tickets} tickets`);
      await seedHistory(tx, scale);
      log('active tickets with SLA clocks');
      await seedActive(tx, scale, teamIds);
      await tx.appSetting.create({ data: { key: 'seed', value: { scale: scaleName, at: new Date().toISOString() } } });
    },
    { timeout: 3 * 3_600_000, maxWait: 60_000 },
  );
  log('analyze');
  await prisma.$executeRawUnsafe('ANALYZE');
  log(`done in ${Math.round((Date.now() - started) / 1000)} s`);
}

async function seedTeams(tx: Tx): Promise<number[]> {
  const ids: number[] = [];
  for (const t of TEAMS) {
    const row = await tx.team.create({
      data: {
        name: t.name,
        timezone: t.timezone,
        weekly: t.weekly as unknown as Prisma.InputJsonValue,
        holidays: [...t.holidays],
        dayLengthMinutes: 'dayLengthMinutes' in t ? t.dayLengthMinutes : null,
        defaultLanguage: t.defaultLanguage,
      },
    });
    ids.push(row.id);
  }
  return ids;
}

async function seedStaff(tx: Tx, teamIds: number[], passwordHash: string): Promise<void> {
  await tx.user.create({
    data: { email: 'admin@helpdesk.local', name: 'Адміністратор', role: 'admin', passwordHash, languages: ['uk', 'en', 'pl'], maxOpenTickets: 50 },
  });
  for (let i = 0; i < teamIds.length; i++) {
    const lead = await tx.user.create({
      data: {
        email: `lead${i + 1}@helpdesk.local`,
        name: `Керівник ${TEAMS[i]!.name}`,
        role: 'lead',
        passwordHash,
        languages: TEAM_LANGUAGES[i]!,
        maxOpenTickets: 10,
      },
    });
    await tx.teamMember.create({ data: { teamId: teamIds[i]!, userId: lead.id } });
  }
  for (let n = 1; n <= 80; n++) {
    const team = (n - 1) % teamIds.length;
    const langs = TEAM_LANGUAGES[team]!;
    const user = await tx.user.create({
      data: {
        email: `agent${String(n).padStart(2, '0')}@helpdesk.local`,
        name: `${FIRST_NAMES[n % FIRST_NAMES.length]} ${LAST_NAMES[n % LAST_NAMES.length]}`,
        role: 'agent',
        passwordHash,
        // every agent speaks the team's main language; extra languages vary
        languages: langs.slice(0, 1 + (n % langs.length)),
        maxOpenTickets: 20 + (n % 3) * 5,
        onShift: n % 4 !== 0, // 60 of 80 on shift
        shiftChangedAt: new Date(),
      },
    });
    await tx.teamMember.create({ data: { teamId: teamIds[team]!, userId: user.id } });
    // every fifth agent also helps a second team
    if (n % 5 === 0) await tx.teamMember.create({ data: { teamId: teamIds[(team + 1) % teamIds.length]!, userId: user.id } });
  }
}

async function seedRouting(tx: Tx, teamIds: number[]): Promise<void> {
  const [kyiv, billing, warsaw, tech] = teamIds as [number, number, number, number];
  await tx.routingRule.createMany({
    data: [
      { name: 'Білінг за адресою', position: 10, toAddress: 'billing@support.local', teamId: billing },
      { name: 'Білінг за темою', position: 20, subjectKeywords: ['рахунок', 'оплата', 'списання', 'invoice', 'faktura', 'zwrot'], teamId: billing },
      { name: 'Технічні питання', position: 30, toAddress: 'tech@support.local', teamId: tech },
      { name: 'API / webhook — терміново', position: 35, subjectKeywords: ['api', 'webhook', 'outage'], teamId: tech, priority: 'high' },
      { name: 'Польська мова', position: 40, language: 'pl', teamId: warsaw },
      { name: 'Англійська мова', position: 50, language: 'en', teamId: tech },
      { name: 'Українська за замовчуванням', position: 100, language: 'uk', teamId: kyiv },
    ],
  });
}

async function seedCustomers(tx: Tx, count: number): Promise<void> {
  await tx.$executeRawUnsafe(`
    INSERT INTO customers (email, name, language, created_at)
    SELECT 'customer' || g || '@example.com',
           (ARRAY[${FIRST_NAMES.map((n) => `'${n}'`).join(',')}])[1 + g % ${FIRST_NAMES.length}] || ' ' ||
           (ARRAY[${LAST_NAMES.map((n) => `'${n}'`).join(',')}])[1 + (g / 7) % ${LAST_NAMES.length}],
           (ARRAY['uk','uk','uk','pl','pl','en'])[1 + g % 6],
           app_now() - interval '760 days' + (g::float8 / ${count}) * interval '750 days'
    FROM generate_series(1, ${count}) g`);
}

/** 2 years of closed tickets and their conversations, generated inside Postgres. */
async function seedHistory(tx: Tx, scale: Scale): Promise<void> {
  const subjects = SUBJECTS.map((s) => `'${s.replace(/'/g, "''")}'`).join(',');
  await tx.$executeRawUnsafe(`
    CREATE TEMP TABLE seed_agents ON COMMIT DROP AS
    SELECT m.team_id, array_agg(u.id ORDER BY u.id) AS ids
    FROM team_members m JOIN users u ON u.id = m.user_id AND u.role = 'agent' GROUP BY m.team_id`);
  await tx.$executeRawUnsafe(`
    CREATE TEMP TABLE seed_teams ON COMMIT DROP AS
    SELECT array_agg(id ORDER BY id) AS ids, array_agg(default_language ORDER BY id) AS langs FROM teams`);

  // created_at spread over 2 years (up to 6 days ago); first response within hours, resolution within days
  await tx.$executeRawUnsafe(`
    INSERT INTO tickets (customer_id, team_id, assignee_id, status, priority, language, subject, channel, to_address,
                         created_at, updated_at, assigned_at, first_response_at, last_customer_message_at, last_agent_reply_at,
                         resolved_at, closed_at, fr_due_at, res_due_at, fr_met, res_met, version)
    SELECT x.customer_id, x.team_id, x.assignee_id, 'closed', x.priority, x.lang, x.subject, x.channel, 'support@support.local',
           x.created, x.closed, x.created + interval '5 minutes', x.fr_at, x.created, x.res_at,
           x.res_at, x.closed, x.fr_due, x.res_due, x.fr_at <= x.fr_due, x.res_at <= x.res_due, 3
    FROM (
      SELECT g,
             1 + floor(random() * ${scale.customers})::int AS customer_id,
             st.ids[1 + g % 4] AS team_id,
             sa.ids[1 + floor(random() * cardinality(sa.ids))::int] AS assignee_id,
             (CASE WHEN r.p < 0.05 THEN 'urgent' WHEN r.p < 0.25 THEN 'high' WHEN r.p < 0.80 THEN 'normal' ELSE 'low' END)::priority AS priority,
             st.langs[1 + g % 4] AS lang,
             (ARRAY[${subjects}])[1 + floor(random() * ${SUBJECTS.length})::int] AS subject,
             (CASE WHEN g % 5 = 0 THEN 'web' ELSE 'email' END)::channel AS channel,
             r.created,
             r.created + r.fr_h * interval '1 hour' AS fr_at,
             r.created + (r.fr_h + r.res_h) * interval '1 hour' AS res_at,
             r.created + (r.fr_h + r.res_h) * interval '1 hour' + interval '3 days' AS closed,
             r.created + (CASE WHEN r.p < 0.05 THEN 1 WHEN r.p < 0.25 THEN 8 WHEN r.p < 0.80 THEN 14 ELSE 60 END) * interval '1 hour' AS fr_due,
             r.created + (CASE WHEN r.p < 0.05 THEN 4 WHEN r.p < 0.25 THEN 24 WHEN r.p < 0.80 THEN 72 ELSE 168 END) * interval '1 hour' AS res_due
      FROM generate_series(1, ${scale.tickets}) g
      CROSS JOIN seed_teams st
      JOIN seed_agents sa ON sa.team_id = st.ids[1 + g % 4]
      CROSS JOIN LATERAL (
        SELECT random() AS p,
               app_now() - interval '6 days' - (random() * interval '724 days') AS created,
               (random() ^ 2) * 16 AS fr_h,
               (random() ^ 2) * 120 AS res_h
        WHERE g IS NOT NULL -- correlate: fresh random() per row
      ) r
    ) x`);
  log('history: messages');

  const pool = phrases(3000);
  await tx.$executeRawUnsafe(`CREATE TEMP TABLE seed_phrases (id int PRIMARY KEY, body text) ON COMMIT DROP`);
  await tx.$executeRaw`INSERT INTO seed_phrases SELECT i, p FROM unnest(${pool}::text[]) WITH ORDINALITY AS u(p, i)`;
  // GIN maintenance per row is slow for millions of rows: drop, bulk insert, rebuild
  await tx.$executeRawUnsafe(`DROP INDEX IF EXISTS messages_body_tsv`);
  await tx.$executeRawUnsafe(`
    INSERT INTO messages (ticket_id, original_ticket_id, kind, author_user_id, author_customer_id, body, created_at, delivery_status, send_at, sent_at)
    SELECT t.id, t.id, k.kind,
           CASE WHEN k.kind IN ('reply', 'note') THEN t.assignee_id END,
           CASE WHEN k.kind = 'customer' THEN t.customer_id END,
           p1.body || ' ' || p2.body || CASE WHEN k.kind = 'customer' THEN ' Замовлення №' || (t.id * 10 + n) ELSE '' END,
           k.at,
           CASE WHEN k.kind = 'reply' THEN 'sent'::delivery_status END,
           CASE WHEN k.kind = 'reply' THEN k.at END,
           CASE WHEN k.kind = 'reply' THEN k.at END
    FROM tickets t
    CROSS JOIN LATERAL generate_series(1, 2 + (t.id % 9)) n
    CROSS JOIN LATERAL (
      SELECT (CASE WHEN n = 1 THEN 'customer' WHEN n % 7 = 0 THEN 'note' WHEN n % 2 = 0 THEN 'reply' ELSE 'customer' END)::message_kind AS kind,
             CASE WHEN n = 1 THEN t.created_at
                  WHEN n = 2 THEN t.first_response_at
                  ELSE t.first_response_at + (t.resolved_at - t.first_response_at) * ((n - 2)::float8 / (1 + t.id % 9)) END AS at
    ) k
    JOIN seed_phrases p1 ON p1.id = 1 + (t.id * 31 + n * 17) % 3000
    JOIN seed_phrases p2 ON p2.id = 1 + (t.id * 13 + n * 101) % 3000
    WHERE t.status = 'closed'`);
  log('history: search index');
  await tx.$executeRawUnsafe(`CREATE INDEX messages_body_tsv ON messages USING gin (body_tsv)`);
  await tx.$executeRawUnsafe(`
    UPDATE tickets t SET last_public_message_id = m.max_id
    FROM (SELECT ticket_id, max(id) AS max_id FROM messages WHERE kind <> 'note' GROUP BY ticket_id) m
    WHERE m.ticket_id = t.id`);
  log('history: surveys');
  await tx.$executeRawUnsafe(`
    INSERT INTO surveys (ticket_id, token_hash, created_at, expires_at, rating, comment, answered_at)
    SELECT id, md5('seed-survey-' || id), closed_at, closed_at + interval '7 days',
           (ARRAY[5,5,5,4,4,4,3,2,1])[1 + floor(random() * 9)::int],
           CASE WHEN id % 5 = 0 THEN 'Дякую за допомогу' END,
           closed_at + interval '2 hours'
    FROM tickets WHERE status = 'closed' AND id % 10 < 4`);
}

interface ActiveSpec {
  status: TicketStatus;
  priority: Priority;
  createdAt: Date;
  respondedAt: Date | null;
  pauseStart: Date | null;
  resolvedAt: Date | null;
}

const H = 3_600_000;

/** ~2 000 tickets in work, with SLA clocks computed by the same code the system uses. */
async function seedActive(tx: Tx, scale: Scale, teamIds: number[]): Promise<void> {
  const [nowRow] = await tx.$queryRaw<{ now: Date }[]>`SELECT app_now() AS now`;
  const now = nowRow!.now.getTime();
  const teams = await tx.team.findMany({ where: { id: { in: teamIds } }, orderBy: { id: 'asc' } });
  // shared objects: an agent in two teams is filled once, by load
  const agentsById = new Map<number, { id: number; free: number; taken: number; langs: string[] }>();
  const agentsByTeam = new Map<number, { id: number; free: number; taken: number; langs: string[] }[]>();
  for (const team of teams) {
    const rows = await tx.$queryRaw<{ id: number; free: number; languages: string[] }[]>`
      SELECT u.id, (u.max_open_tickets - u.open_count) AS free, u.languages FROM users u
      JOIN team_members m ON m.user_id = u.id AND m.team_id = ${team.id}
      WHERE u.role = 'agent' AND u.on_shift ORDER BY u.id`;
    agentsByTeam.set(
      team.id,
      rows.map((r) => {
        const a = agentsById.get(r.id) ?? { id: r.id, free: r.free, taken: 0, langs: r.languages };
        agentsById.set(r.id, a);
        return a;
      }),
    );
  }
  let rnd = 7;
  const random = () => {
    rnd = (rnd * 1103515245 + 12345) & 0x7fffffff;
    return rnd / 0x7fffffff;
  };
  const pool = phrases(200);
  const total = scale.active + scale.resolvedRecent;
  for (let i = 0; i < total; i++) {
    const team = teams[i % teams.length]!;
    const calendar = teamCalendar(team);
    const breachSoon = i < scale.breachSoon;
    const resolved = i >= scale.active;
    const p = random();
    const priority: Priority = breachSoon ? 'urgent' : p < 0.08 ? 'urgent' : p < 0.3 ? 'high' : p < 0.85 ? 'normal' : 'low';
    const s = random();
    const status: TicketStatus = resolved ? 'resolved' : breachSoon ? 'new' : s < 0.3 ? 'new' : s < 0.7 ? 'open' : s < 0.85 ? 'waiting_customer' : 'on_hold';

    // pick a creation time whose open deadlines are still ahead (at least 15 minutes), halving the age until so
    let spec: ActiveSpec | null = null;
    let age = breachSoon ? (50 + random() * 9) * 60_000 : random() * 4 * 24 * H;
    for (let attempt = 0; attempt < 12; attempt++) {
      const createdAt = new Date(now - age);
      const respondedAt = status === 'new' ? null : new Date(createdAt.getTime() + Math.min(age / 3, (0.2 + random()) * H));
      const pauseStart = status === 'waiting_customer' || resolved ? new Date(now - Math.min(age / 4, random() * 6 * H)) : null;
      const sla = computeSla({
        createdAt: createdAt.getTime(),
        priority,
        calendar,
        pauses: pauseStart ? [{ start: pauseStart.getTime(), end: null }] : [],
      });
      const frOk = respondedAt || breachSoon || sla.firstResponse.dueAt! > now + 15 * 60_000;
      const resOk = resolved || sla.resolution.dueAt === null || sla.resolution.dueAt > now + 15 * 60_000;
      if ((frOk && resOk) || attempt === 11) {
        spec = { status, priority, createdAt, respondedAt, pauseStart, resolvedAt: resolved ? pauseStart : null };
        break;
      }
      age /= 2;
    }
    await insertActive(tx, spec!, team, calendar, agentsByTeam.get(team.id)!, random, pool, now, i % 10 === 9 && !resolved);
  }
}

async function insertActive(
  tx: Tx,
  spec: ActiveSpec,
  team: { id: number; defaultLanguage: string },
  calendar: ReturnType<typeof teamCalendar>,
  agents: { id: number; free: number; taken: number; langs: string[] }[],
  random: () => number,
  pool: string[],
  now: number,
  leaveQueued: boolean,
): Promise<void> {
  const language = team.defaultLanguage;
  // fill agents evenly: the one with most free slots who speaks the language; ~10 % stay in the queue
  let assignee: { id: number; free: number; taken: number } | null = null;
  if (!leaveQueued) {
    for (const a of agents) if (a.free > 0 && a.langs.includes(language) && (!assignee || a.taken < assignee.taken)) assignee = a;
  }
  if (assignee) {
    assignee.free -= 1;
    assignee.taken += 1;
  }
  const customerId = 1 + Math.floor(random() * 2_000);
  const subject = SUBJECTS[Math.floor(random() * SUBJECTS.length)]!;
  const sla = computeSla({
    createdAt: spec.createdAt.getTime(),
    priority: spec.priority,
    calendar,
    pauses: spec.pauseStart ? [{ start: spec.pauseStart.getTime(), end: null }] : [],
  });
  const d = (ms: number | null) => (ms === null ? null : new Date(ms));
  const ticket = {
    status: spec.status,
    firstResponseAt: spec.respondedAt,
    frDueAt: d(sla.firstResponse.dueAt),
    frWarnAt: d(sla.firstResponse.warnAt),
    resDueAt: d(sla.resolution.dueAt),
    resWarnAt: d(sla.resolution.warnAt),
    // points already behind us at seed time count as warned (history), so the start is not a storm
    frWarnedAt: sla.firstResponse.warnAt !== null && sla.firstResponse.warnAt <= now ? d(sla.firstResponse.warnAt) : null,
    frBreachedAt: null,
    resWarnedAt: sla.resolution.warnAt !== null && sla.resolution.warnAt <= now ? d(sla.resolution.warnAt) : null,
    resBreachedAt: null,
  };
  const next = nextInstants(ticket as never);
  const created = await tx.ticket.create({
    data: {
      customerId,
      teamId: team.id,
      assigneeId: assignee?.id ?? null,
      status: spec.status,
      priority: spec.priority,
      language,
      subject,
      channel: 'email',
      toAddress: 'support@support.local',
      createdAt: spec.createdAt,
      updatedAt: spec.respondedAt ?? spec.createdAt,
      assignedAt: assignee ? new Date(spec.createdAt.getTime() + 60_000) : null,
      queuedAt: assignee ? null : spec.createdAt,
      firstResponseAt: spec.respondedAt,
      lastCustomerMessageAt: spec.createdAt,
      lastAgentReplyAt: spec.respondedAt,
      resolvedAt: spec.resolvedAt,
      autocloseAt: spec.resolvedAt ? new Date(spec.resolvedAt.getTime() + 72 * H) : null,
      slaPausedAt: spec.pauseStart,
      frDueAt: ticket.frDueAt,
      frWarnAt: ticket.frWarnAt,
      frWarnedAt: ticket.frWarnedAt,
      resDueAt: ticket.resDueAt,
      resWarnAt: ticket.resWarnAt,
      resWarnedAt: ticket.resWarnedAt,
      frMet: spec.respondedAt && ticket.frDueAt ? spec.respondedAt <= ticket.frDueAt : null,
      resMet: spec.resolvedAt ? true : null,
      slaNextDueAt: spec.resolvedAt ? null : next.slaNextDueAt,
      slaNextEventAt: spec.resolvedAt ? null : next.slaNextEventAt,
    },
  });
  if (spec.pauseStart) await tx.slaPause.create({ data: { ticketId: created.id, startedAt: spec.pauseStart } });
  const first = await tx.message.create({
    data: {
      ticketId: created.id,
      originalTicketId: created.id,
      kind: 'customer',
      authorCustomerId: customerId,
      body: `${pool[created.id % pool.length]} ${pool[(created.id * 7) % pool.length]}`,
      createdAt: spec.createdAt,
    },
  });
  let lastPublic = first.id;
  if (spec.respondedAt && assignee) {
    const reply = await tx.message.create({
      data: {
        ticketId: created.id,
        originalTicketId: created.id,
        kind: 'reply',
        authorUserId: assignee.id,
        body: pool[(created.id * 3) % pool.length]!,
        createdAt: spec.respondedAt,
        deliveryStatus: 'sent',
        sendAt: spec.respondedAt,
        sentAt: spec.respondedAt,
      },
    });
    lastPublic = reply.id;
  }
  await tx.ticket.update({ where: { id: created.id }, data: { lastPublicMessageId: lastPublic } });
  await tx.ticketEvent.create({
    data: { ticketId: created.id, teamId: team.id, type: 'ticket_created', actorKind: 'customer', public: true, data: { channel: 'email', seeded: true }, createdAt: spec.createdAt },
  });
  if (assignee) {
    await tx.ticketEvent.create({
      data: { ticketId: created.id, teamId: team.id, type: 'assigned', actorKind: 'system', data: { to: assignee.id, by: 'auto', seeded: true }, createdAt: spec.createdAt },
    });
  }
}

async function main(): Promise<void> {
  const prisma = createPrisma();
  try {
    await seed(prisma);
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((err: unknown) => {
    console.error('[seed] failed', err);
    process.exit(1);
  });
}
