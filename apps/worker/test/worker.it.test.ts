import type { ChildProcess } from 'node:child_process';
import {
  addAgentMessage,
  applyStatus,
  assignQueued,
  createTicket,
  ingestInbound,
  inTx,
  jobs,
  lockTicket,
  setClockOffset,
} from '@helpdesk/core';
import { Queue } from 'bullmq';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { Reconciler } from '../src/reconciler';
import {
  closeShared,
  db,
  enqueue,
  enqueueEffects,
  InProcessWorker,
  makeAgents,
  makeTeam,
  redis,
  resetAll,
  routeAllTo,
  sleep,
  spawnWorker,
  startInProcess,
  startRejectingSmtp,
  startStub,
  Stub,
  until,
} from './helpers';

const H = 3_600_000;
const procs: ChildProcess[] = [];
const inproc: InProcessWorker[] = [];
const stubs: Stub[] = [];

afterEach(async () => {
  procs.splice(0).forEach((p) => p.kill('SIGKILL'));
  await Promise.all(inproc.splice(0).map((w) => w.stop()));
  await Promise.all(stubs.splice(0).map((s) => s.close()));
});

afterAll(closeShared);

const count = async (sql: TemplateStringsArray, ...values: unknown[]) => Number((await db.$queryRaw<{ n: bigint }[]>(sql, ...values))[0]!.n);

async function newTicket(email: string) {
  const { value, effects } = await inTx(db, (ctx) => createTicket(ctx, { customer: { email }, subject: 'Не працює', body: 'Добрий день, не працює оплата', channel: 'web', language: 'uk' }));
  await enqueueEffects(effects);
  return value.ticket;
}

/** (ticket, type, clock) → how many times it fired */
async function slaFired(): Promise<Map<string, { n: number; late: boolean }>> {
  const rows = await db.ticketEvent.findMany({ where: { type: { in: ['sla_warning', 'sla_breached'] } } });
  const out = new Map<string, { n: number; late: boolean }>();
  for (const r of rows) {
    const d = r.data as { clock: string; late: boolean };
    const key = `${r.ticketId}:${r.type}:${d.clock}`;
    const prev = out.get(key);
    out.set(key, { n: (prev?.n ?? 0) + 1, late: d.late });
  }
  return out;
}

describe('kill -9 under a stream of inbound mail, three workers, mail chaos', () => {
  it('every mail becomes exactly one ticket, limits hold, acks leave once (a mail killed mid-SMTP repeats with its Message-ID); a freed slot is refilled at once', async () => {
    await resetAll({ frozenAt: null }); // real time: SMTP retries back off by the clock
    const team = await makeTeam();
    const agents = await makeAgents(team.id, 10, 20);
    await routeAllTo(team.id);
    const stub = await startStub(true); // every 10th SMTP transaction → 451
    stubs.push(stub);
    procs.push(spawnWorker('w1', stub.port), spawnWorker('w2', stub.port), spawnWorker('w3', stub.port));

    const N = 500;
    let killedAt = 0;
    for (let i = 0; i < N; i++) {
      const mail = { messageId: `<m${i}@customer.test>`, from: `c${i}@customer.test`, to: 'support@support.local', subject: `Питання ${i}`, text: 'Добрий день, не працює оплата', headers: {} };
      // chaos: the same mail arrives twice at once (two api copies)
      const [a, b] = await Promise.all([ingestInbound(db, mail), ingestInbound(db, mail)]);
      expect([a.duplicate, b.duplicate].sort()).toEqual([false, true]);
      await enqueue([jobs.processInbound(a.id)]);
      if (i === 150) {
        procs[0]!.kill('SIGKILL'); // mid-stream, jobs in flight
        killedAt = Date.now();
        procs.push(spawnWorker('w4', stub.port));
      }
    }

    await until(async () => (await count`SELECT count(*) AS n FROM inbound_emails WHERE processed_at IS NULL`) === 0, 120_000);
    expect(await db.ticket.count()).toBe(N);
    expect(await db.message.count()).toBe(N);
    expect(await count`SELECT count(DISTINCT inbound_email_id) AS n FROM messages`).toBe(N);

    // limits: 10 agents × 20, the remaining 300 wait in the queue
    await until(async () => (await db.ticket.count({ where: { assigneeId: { not: null } } })) === 200, 30_000);
    await sleep(1_500);
    const load = await db.user.findMany({ where: { id: { in: agents.map((a) => a.id) } }, select: { openCount: true } });
    expect(load.map((l) => l.openCount)).toEqual(Array(10).fill(20));
    expect(await db.ticket.count({ where: { assigneeId: null } })).toBe(300);

    // every acknowledgement delivered despite 451s and the killed worker
    await until(async () => (await db.outboundEmail.count({ where: { status: { not: 'sent' } } })) === 0, 150_000, 500);
    const outbox = await db.outboundEmail.count();
    expect(outbox).toBe(N);
    const delivered = stub.store.listOutgoing();
    expect(delivered).toHaveLength(N);
    // Exactly once, except for the one case no sender can rule out: the SMTP server accepted a mail
    // and the worker was killed before it stored `sent`. After the lease that mail goes out again with
    // the SAME Message-ID (the recipient sees one message). Only mails in flight at the kill may repeat:
    // at most one SMTP pool (4 connections) of the killed worker, accepted before the kill.
    const repeated = delivered.filter((m) => m.deliveries !== 1);
    expect(repeated.length).toBeLessThanOrEqual(4);
    for (const m of repeated) {
      expect(m.deliveries).toBe(2);
      expect(new Date(m.receivedAt).getTime()).toBeLessThanOrEqual(killedAt + 1_000);
    }
    expect(new Set(delivered.map((m) => m.messageId)).size).toBe(N);
    expect(await db.outboundEmail.count({ where: { attempts: { gt: 1 } } })).toBeGreaterThan(0); // retries happened

    // closing a ticket frees a slot: the next queued ticket is assigned right away
    const owned = await db.ticket.findFirstOrThrow({ where: { assigneeId: agents[0]!.id } });
    const { effects } = await inTx(db, async (ctx) => applyStatus(ctx, await lockTicket(ctx, owned.id), 'resolved', { kind: 'agent', userId: agents[0]!.id }));
    const t0 = Date.now();
    await enqueueEffects(effects);
    await until(async () => (await db.user.findUniqueOrThrow({ where: { id: agents[0]!.id } })).openCount === 20, 5_000, 50);
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(await db.ticket.count({ where: { assigneeId: null, status: { not: 'resolved' } } })).toBe(299);
  });
});

describe('FLUSHALL with timers running', () => {
  it('SLA warnings/breaches, delayed send, auto-close and assignment continue from the database, once each', async () => {
    await resetAll();
    const team = await makeTeam();
    const [agent] = await makeAgents(team.id, 1, 20);
    await routeAllTo(team.id, 'urgent'); // 1 h / 4 h, around the clock
    const stub = await startStub();
    stubs.push(stub);

    const t1 = await newTicket('one@customer.test');
    const t2 = await newTicket('two@customer.test');
    const t3 = await newTicket('three@customer.test');
    await assignQueued(db, team.id);
    const reply = await inTx(db, (ctx) => addAgentMessage(ctx, { ticketId: t1.id, kind: 'reply', body: 'Дивимось', lastSeenMessageId: null, confirm: true }, { kind: 'agent', userId: agent!.id }));
    await enqueueEffects(reply.effects);
    const resolved = await inTx(db, async (ctx) => applyStatus(ctx, await lockTicket(ctx, t2.id), 'resolved', { kind: 'agent', userId: agent!.id }));
    await enqueueEffects(resolved.effects);
    expect(await redis.dbsize()).toBeGreaterThan(0);

    await redis.flushdb(); // every delayed job is gone
    await setClockOffset(db, 73 * H); // past every SLA instant and the 72 h auto-close

    const w = startInProcess(stub.port);
    inproc.push(w);
    await until(async () => (await db.ticket.findUniqueOrThrow({ where: { id: t2.id } })).status === 'closed', 20_000);
    await until(async () => (await db.message.findUniqueOrThrow({ where: { id: reply.value.id } })).deliveryStatus === 'sent', 20_000);
    await until(async () => (await slaFired()).size >= 4, 20_000);
    await w.sweeper.sweep();
    await w.sweeper.sweep();
    await sleep(500);

    const fired = await slaFired();
    expect([...fired.values()].every((v) => v.n === 1)).toBe(true);
    for (const key of ['first_response', 'resolution'].flatMap((c) => [`sla_warning:${c}`, `sla_breached:${c}`])) {
      expect(fired.get(`${t3.id}:${key}`)).toEqual({ n: 1, late: true });
    }
    expect(await db.outboundEmail.count({ where: { messageId: reply.value.id } })).toBe(1);
    await until(async () => stub.store.listOutgoing({ to: 'one@customer.test' }).some((m) => m.subject.startsWith('Re:')), 10_000);
    expect(stub.store.listOutgoing({ to: 'one@customer.test' }).filter((m) => m.subject.startsWith('Re:'))).toHaveLength(1);
    expect(await db.survey.count({ where: { ticketId: t2.id } })).toBe(1);
  });

  it('the reconciler puts lost future timers back into BullMQ, once each, so they fire on time', async () => {
    await resetAll();
    const team = await makeTeam();
    const [agent] = await makeAgents(team.id, 1, 20);
    await routeAllTo(team.id, 'urgent'); // first SLA point (80 % of 1 h) is 48 min ahead
    const stub = await startStub();
    stubs.push(stub);
    const t1 = await newTicket('r1@customer.test');
    const t2 = await newTicket('r2@customer.test');
    await assignQueued(db, team.id);
    const reply = await inTx(db, (ctx) => addAgentMessage(ctx, { ticketId: t1.id, kind: 'reply', body: 'Дивимось', lastSeenMessageId: null, confirm: true }, { kind: 'agent', userId: agent!.id }));
    const resolved = await inTx(db, async (ctx) => applyStatus(ctx, await lockTicket(ctx, t2.id), 'resolved', { kind: 'agent', userId: agent!.id }));
    await enqueueEffects(reply.effects);
    await enqueueEffects(resolved.effects);

    await redis.flushdb();
    await setClockOffset(db, 72 * H - 5 * 60_000); // auto-close of t2 is 5 min ahead; SLA points of t1 are in the past
    const t3 = await newTicket('r3@customer.test'); // its first SLA point (warning at 80 % of 1 h) is 48 min ahead
    await redis.flushdb();

    const w = startInProcess(stub.port, { queues: false, sweep: false, reconcileHorizonMs: 60 * 60_000 });
    inproc.push(w);
    const reconciler = new Reconciler(w.rt);
    const delayedIds = async (name: 'sla' | 'autoclose' | 'release') => {
      const q = new Queue(name, { connection: redis });
      try {
        return (await q.getDelayed()).map((j) => j.id);
      } finally {
        await q.close();
      }
    };

    const n = await reconciler.run();
    expect(n).toBeGreaterThan(0);
    const t2row = await db.ticket.findUniqueOrThrow({ where: { id: t2.id } });
    expect(await delayedIds('autoclose')).toEqual([jobs.autoclose(t2.id, t2row.autocloseAt!).jobId]);
    // run twice: jobs keep their deterministic ids, nothing is duplicated
    await reconciler.run();
    expect(await delayedIds('autoclose')).toHaveLength(1);
    // t1's reply is long past its undo window and t1's SLA points are past: that is the sweeper's job, not a timer
    expect(await delayedIds('release')).toHaveLength(0);
    expect((await delayedIds('sla')).every((id) => !String(id).startsWith(`sla-${t1.id}-`))).toBe(true);
    const t3row = await db.ticket.findUniqueOrThrow({ where: { id: t3.id } });
    expect(await delayedIds('sla')).toEqual([jobs.slaTick(t3.id, t3row.slaNextEventAt!).jobId]);
    // when it comes due, the job the timer runs fires the warning once
    await setClockOffset(db, 72 * H - 5 * 60_000 + 49 * 60_000);
    await w.handlers.sla(t3.id);
    expect(await db.ticketEvent.count({ where: { ticketId: t3.id, type: 'sla_warning' } })).toBe(1);
  });

  it('a queue that lost its "assign" jobs is drained by the sweeper', async () => {
    await resetAll();
    const team = await makeTeam();
    await routeAllTo(team.id);
    const stub = await startStub();
    stubs.push(stub);
    for (let i = 0; i < 5; i++) await newTicket(`q${i}@customer.test`);
    await redis.flushdb();
    const agents = await makeAgents(team.id, 1, 3); // a free agent appears, but no job says so
    const w = startInProcess(stub.port, { queues: false });
    inproc.push(w);
    await until(async () => (await db.user.findUniqueOrThrow({ where: { id: agents[0]!.id } })).openCount === 3, 10_000);
    expect(await db.ticket.count({ where: { assigneeId: null } })).toBe(2);
  });
});

describe('worker switched off for two hours', () => {
  it('catches up the missed warnings and breaches once each, marked late', async () => {
    await resetAll();
    const team = await makeTeam();
    await makeAgents(team.id, 1);
    await routeAllTo(team.id, 'urgent');
    const a = await newTicket('a@customer.test');
    const b = await newTicket('b@customer.test');
    await assignQueued(db, team.id);
    await setClockOffset(db, 2 * H);

    const stub = await startStub();
    stubs.push(stub);
    const w1 = startInProcess(stub.port);
    const w2 = startInProcess(stub.port); // two workers catching up at the same time
    inproc.push(w1, w2);
    await until(async () => (await slaFired()).size === 4, 15_000);
    await Promise.all([w1.sweeper.sweep(), w2.sweeper.sweep()]);
    const fired = await slaFired();
    for (const t of [a, b]) {
      expect(fired.get(`${t.id}:sla_warning:first_response`)).toEqual({ n: 1, late: true });
      expect(fired.get(`${t.id}:sla_breached:first_response`)).toEqual({ n: 1, late: true });
      expect(fired.has(`${t.id}:sla_warning:resolution`)).toBe(false); // 2 h < 80% of 4 h
    }
    // escalation mails to leads are not duplicated either
    expect(await count`SELECT count(*) AS n FROM notifications GROUP BY ticket_id, type ORDER BY 1 DESC LIMIT 1`).toBe(1);
  });
});

describe('several workers, one job', () => {
  it('the same outbox mail and the same reply release raced by three workers happen once', async () => {
    await resetAll();
    const team = await makeTeam();
    const [agent] = await makeAgents(team.id, 1);
    await routeAllTo(team.id);
    const stub = await startStub();
    stubs.push(stub);
    const ws = [0, 1, 2].map(() => startInProcess(stub.port, { queues: false, sweep: false }));
    inproc.push(...ws);

    const t = await newTicket('race@customer.test');
    const ack = await db.outboundEmail.findFirstOrThrow({ where: { ticketId: t.id } });
    const sent = await Promise.all(ws.map((w) => w.handlers.outbound(ack.id)));
    expect(sent.filter((s) => s === 'sent')).toHaveLength(1);
    expect(sent.filter((s) => s === 'skipped')).toHaveLength(2);

    await assignQueued(db, team.id);
    const reply = await inTx(db, (ctx) => addAgentMessage(ctx, { ticketId: t.id, kind: 'reply', body: 'Готово', lastSeenMessageId: null, confirm: true }, { kind: 'agent', userId: agent!.id }));
    await setClockOffset(db, 11_000);
    const released = await Promise.all(ws.map((w) => w.handlers.release(reply.value.id)));
    expect(released.filter(Boolean)).toHaveLength(1);
    const replyMail = await db.outboundEmail.findFirstOrThrow({ where: { messageId: reply.value.id } });
    await Promise.all(ws.map((w) => w.handlers.outbound(replyMail.id)));
    expect(stub.store.listOutgoing({ to: 'race@customer.test' }).map((m) => m.deliveries)).toEqual([1, 1]);
  });
});

describe('failing jobs', () => {
  it('are retried with backoff and, when attempts run out, recorded for the administrator', async () => {
    await resetAll();
    const stub = await startStub();
    stubs.push(stub);
    const w = startInProcess(stub.port, { sweep: false });
    inproc.push(w);
    await enqueue([jobs.processInbound(424242)]); // no such mail: fails every time (JOB_ATTEMPTS=3)
    await until(async () => (await db.jobFailure.count({ where: { queue: 'inbound' } })) === 1, 15_000);
    const f = await db.jobFailure.findFirstOrThrow();
    expect(f).toMatchObject({ jobName: 'process', attempts: 3, payload: { inboundId: 424242 } });
  });

  it('a permanent SMTP rejection marks the mail failed at once and lists it', async () => {
    await resetAll();
    const team = await makeTeam();
    await routeAllTo(team.id);
    const smtp = await startRejectingSmtp();
    const w = startInProcess(smtp.port, { sweep: false, queues: false });
    inproc.push(w);
    try {
      await newTicket('bounce@customer.test');
      const mail = await db.outboundEmail.findFirstOrThrow();
      expect(await w.handlers.outbound(mail.id)).toBe('failed');
      expect(await db.outboundEmail.findUniqueOrThrow({ where: { id: mail.id } })).toMatchObject({ status: 'failed', attempts: 1 });
      expect(await db.jobFailure.count({ where: { queue: 'outbound', jobKey: `outbound-${mail.id}` } })).toBe(1);
    } finally {
      await smtp.close();
    }
  });
});
