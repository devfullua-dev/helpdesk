import { PrismaClient } from '@prisma/client';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { inTx } from '../src/db';
import { setShift, takeTicket, transferTicket } from '../src/assignment';
import { applyStatus, lockTicket } from '../src/tickets/core';
import { createTicket } from '../src/tickets/service';
import { jobs } from '../src/jobs';
import { replyAndRelease } from './flows';
import {
  activeLoad, advanceClock, clients, drain, expectCountersConsistent, H, makeAgent, makeTeam, MIN, newTicket, rejects, resetDb, routeAllTo, run,
} from './helpers';

const [apiA, apiB, w1, w2, w3] = clients(5, 15) as [PrismaClient, PrismaClient, PrismaClient, PrismaClient, PrismaClient];
afterAll(() => Promise.all([apiA, apiB, w1, w2, w3].map((c) => c.$disconnect())));
beforeEach(() => resetDb(apiA));

describe('invariant 1: agent limit', () => {
  it('#6: 500 simultaneous tickets via 2 api copies, 3 workers assigning — 10 agents × 20, 300 queued, ±1', async () => {
    const team = await makeTeam(apiA, 'Load');
    await routeAllTo(apiA, team.id);
    const agents: { id: number }[] = [];
    for (let i = 0; i < 10; i++) agents.push(await makeAgent(apiA, `a${i}@x`, [team.id], { max: 20 }));

    const workers = [w1, w2, w3];
    let k = 0;
    // every created ticket immediately triggers an assignment run on a random worker — all concurrently
    await Promise.all(
      Array.from({ length: 500 }, async (_, i) => {
        await newTicket(i % 2 ? apiA : apiB, `c${i}@example.com`);
        await drain(workers[k++ % 3]!, team.id);
      }),
    );
    await Promise.all(workers.map((w) => drain(w, team.id)));

    const load = await activeLoad(apiA);
    const counts = agents.map((a) => load.get(a.id)!);
    expect(counts).toEqual(Array(10).fill(20));
    const queued = await apiA.ticket.count({ where: { assigneeId: null, status: 'new' } });
    expect(queued).toBe(300);
    await expectCountersConsistent(apiA);

    // closing a ticket frees a slot: the next one in the queue goes to that agent at once
    const one = await apiA.ticket.findFirstOrThrow({ where: { assigneeId: agents[3]!.id } });
    const { effects } = await inTx(apiA, async (ctx) => applyStatus(ctx, await lockTicket(ctx, one.id), 'resolved', { kind: 'agent', userId: agents[3]!.id }));
    expect([...effects.assignTeams]).toEqual([team.id]);
    expect(await drain(w2, team.id)).toBe(1);
    expect((await activeLoad(apiA)).get(agents[3]!.id)).toBe(20);
    expect(await apiA.ticket.count({ where: { assigneeId: null, status: 'new' } })).toBe(299);
  });

  it('spreads within one ticket while filling, prefers whoever waited longest on ties', async () => {
    const team = await makeTeam(apiA, 'Spread');
    await routeAllTo(apiA, team.id);
    const a = await makeAgent(apiA, 'a@x', [team.id], { max: 5 });
    const b = await makeAgent(apiA, 'b@x', [team.id], { max: 5 });
    const c = await makeAgent(apiA, 'c@x', [team.id], { max: 5 });
    for (let i = 0; i < 7; i++) {
      await newTicket(apiA, `s${i}@example.com`);
      await drain(apiA, team.id);
      const load = await activeLoad(apiA);
      const v = [a, b, c].map((u) => load.get(u.id)!);
      expect(Math.max(...v) - Math.min(...v)).toBeLessThanOrEqual(1);
    }
    // 7 tickets: a, b, c, a, b, c, a — the 7th goes to the one without a new ticket for the longest
    const load = await activeLoad(apiA);
    expect([load.get(a.id), load.get(b.id), load.get(c.id)]).toEqual([3, 2, 2]);
  });

  it('only on-shift agents with the language; nobody fits → the ticket waits in the queue', async () => {
    const team = await makeTeam(apiA, 'Lang');
    await routeAllTo(apiA, team.id);
    const off = await makeAgent(apiA, 'off@x', [team.id], { onShift: false, languages: ['uk'] });
    const pl = await makeAgent(apiA, 'pl@x', [team.id], { languages: ['pl'] });
    const { ticket } = await newTicket(apiA);
    expect(await drain(apiA, team.id)).toBe(0);
    const { effects } = await setShift(apiA, off.id, true, { kind: 'agent', userId: off.id });
    expect([...effects.assignTeams]).toEqual([team.id]);
    await drain(apiA, team.id);
    expect((await apiA.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).assigneeId).toBe(off.id);
    expect((await activeLoad(apiA)).get(pl.id)).toBe(0);
  });

  it('a queue head in a language nobody on shift speaks does not block tickets behind it', async () => {
    const team = await makeTeam(apiA, 'LangHead');
    await routeAllTo(apiA, team.id);
    const uk = await makeAgent(apiA, 'uk@x', [team.id], { languages: ['uk'], max: 5 });
    // more than one assignment batch (100) of Polish tickets first, then one Ukrainian
    for (let i = 0; i < 120; i++) {
      await run(apiA, (ctx) => createTicket(ctx, { customer: { email: `pl${i}@example.com` }, subject: 'Pytanie', body: 'Dzień dobry', channel: 'web', language: 'pl' }));
    }
    const { ticket } = await newTicket(apiA, 'late@example.com');
    expect(await drain(apiA, team.id)).toBe(1);
    expect((await apiA.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).assigneeId).toBe(uk.id);
    expect(await apiA.ticket.count({ where: { teamId: team.id, assigneeId: null, language: 'pl' } })).toBe(120);
  });

  it('an assignment run starts only after its quarter-second, so it sees every ticket that asked for it', () => {
    const first = jobs.assign(7, 10_010);
    const later = jobs.assign(7, 10_240);
    expect(later.jobId).toBe(first.jobId); // coalesced
    // both run at 10 250, after either commit
    expect(10_010 + first.delayMs!).toBe(10_250);
    expect(10_240 + later.delayMs!).toBe(10_250);
    expect(jobs.assign(7, 10_250).jobId).not.toBe(first.jobId);
  });

  it('the database refuses to overfill an agent, whatever the code does', async () => {
    const team = await makeTeam(apiA, 'Hard');
    await routeAllTo(apiA, team.id);
    const a = await makeAgent(apiA, 'a@x', [team.id], { max: 1 });
    const t1 = (await newTicket(apiA, 'x1@example.com')).ticket;
    const t2 = (await newTicket(apiA, 'x2@example.com')).ticket;
    await apiA.ticket.update({ where: { id: t1.id }, data: { assigneeId: a.id } });
    const err = await rejects(apiA.ticket.update({ where: { id: t2.id }, data: { assigneeId: a.id } }));
    expect(err.message).toContain('users_open_count_range');
    const err2 = await rejects(run(apiA, (ctx) => takeTicket(ctx, t2.id, { kind: 'agent', userId: a.id })));
    expect(err2.code).toBe('AGENT_AT_CAPACITY');
  });

  it('shift end returns tickets not answered within the last hour; answered ones stay', async () => {
    const team = await makeTeam(apiA, 'Shift');
    await routeAllTo(apiA, team.id);
    const a = await makeAgent(apiA, 'a@x', [team.id]);
    const stale = (await newTicket(apiA, 's1@example.com')).ticket;
    const answered = (await newTicket(apiA, 's2@example.com')).ticket;
    const silent = (await newTicket(apiA, 's3@example.com')).ticket;
    await drain(apiA, team.id);
    await replyAndRelease(apiA, stale.id, a.id);
    await advanceClock(apiA, 2 * H);
    await replyAndRelease(apiA, answered.id, a.id);
    await advanceClock(apiA, 10 * MIN);

    const { returned } = await setShift(apiA, a.id, false, { kind: 'agent', userId: a.id });
    expect(returned.sort()).toEqual([stale.id, silent.id].sort());
    expect((await apiA.ticket.findUniqueOrThrow({ where: { id: answered.id } })).assigneeId).toBe(a.id);
    expect((await apiA.ticket.findUniqueOrThrow({ where: { id: stale.id } })).assigneeId).toBeNull();
    const ev = await apiA.ticketEvent.findFirst({ where: { ticketId: stale.id, type: 'unassigned' } });
    expect(ev?.data).toMatchObject({ reason: 'shift_ended', from: a.id });
    await expectCountersConsistent(apiA);
  });
});

describe('invariant 2: one owner', () => {
  it('#7: auto-assignment, lead transfer and "take" at the same time → one owner, honest history', async () => {
    const team = await makeTeam(apiA, 'Race');
    await routeAllTo(apiA, team.id);
    const auto = await makeAgent(apiA, 'auto@x', [team.id], { max: 100 });
    const taker = await makeAgent(apiA, 'taker@x', [team.id], { max: 100, onShift: false });
    const target = await makeAgent(apiA, 'target@x', [team.id], { max: 100, onShift: false });
    const lead = await makeAgent(apiA, 'lead@x', [team.id], { role: 'lead', onShift: false });

    for (let round = 0; round < 40; round++) {
      const { ticket } = await newTicket(apiA, `r${round}@example.com`);
      const results = await Promise.allSettled([
        drain(w1, team.id),
        run(apiB, (ctx) => transferTicket(ctx, ticket.id, target.id, { kind: 'lead', userId: lead.id })),
        run(w2, (ctx) => takeTicket(ctx, ticket.id, { kind: 'agent', userId: taker.id })),
      ]);
      for (const r of results) {
        if (r.status === 'rejected') expect((r.reason as { code: string }).code).toBe('ALREADY_ASSIGNED');
      }
      const final = await apiA.ticket.findUniqueOrThrow({ where: { id: ticket.id } });
      expect([auto.id, taker.id, target.id]).toContain(final.assigneeId);
      // history replays to the final owner: each "assigned" row names the owner it replaced
      const events = await apiA.ticketEvent.findMany({ where: { ticketId: ticket.id, type: 'assigned' }, orderBy: { id: 'asc' } });
      let owner: number | null = null;
      for (const e of events) {
        const d = e.data as { to: number; from?: number | null; by: string };
        if (d.by === 'transfer') expect(d.from ?? null).toBe(owner);
        else expect(owner).toBeNull(); // auto and take only ever take an unassigned ticket
        owner = d.to;
      }
      expect(owner).toBe(final.assigneeId);
    }
    await expectCountersConsistent(apiA);
  });
});
