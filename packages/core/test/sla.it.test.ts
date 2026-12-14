import { PrismaClient } from '@prisma/client';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { inTx } from '../src/db';
import { changePriority, changeTeam } from '../src/tickets/service';
import { applyStatus, lockTicket } from '../src/tickets/core';
import { dueSlaTickets, runSlaTick } from '../src/sweeps';
import { customerWebReply } from '../src/customer';
import { advanceClock, clients, H, makeAgent, makeTeam, MIN, newTicket, resetDb, routeAllTo, run } from './helpers';

const prismas = clients(5, 8);
const db = prismas[0]!;
afterAll(() => Promise.all(prismas.map((c) => c.$disconnect())));
beforeEach(() => resetDb(db));

async function fireAllDue(workers: PrismaClient[]): Promise<void> {
  // several workers sweeping the same due set at the same time
  await Promise.all(
    workers.map(async (w) => {
      for (const id of await dueSlaTickets(w)) await runSlaTick(w, id);
    }),
  );
}

async function events(ticketId: number, type: string) {
  return db.ticketEvent.findMany({ where: { ticketId, type }, orderBy: { id: 'asc' } });
}

describe('invariant 3: SLA', () => {
  it('warning at 80 % and breach fire on time and exactly once, even with 5 concurrent sweepers', async () => {
    const team = await makeTeam(db, 'SLA');
    await routeAllTo(db, team.id, 'urgent');
    const agent = await makeAgent(db, 'a@x', [team.id]);
    const lead = await makeAgent(db, 'lead@x', [team.id], { role: 'lead', onShift: false });
    const { ticket } = await newTicket(db);
    await run(db, async (ctx) => {
      await ctx.tx.ticket.update({ where: { id: ticket.id }, data: { assigneeId: agent.id } });
    });
    expect(ticket.frDueAt!.getTime() - ticket.createdAt.getTime()).toBe(H);

    await advanceClock(db, 47 * MIN);
    await fireAllDue(prismas);
    expect(await events(ticket.id, 'sla_warning')).toHaveLength(0);

    await advanceClock(db, MIN); // 48 min = 80 % of 1 h
    await fireAllDue(prismas);
    await fireAllDue(prismas);
    const warnings = await events(ticket.id, 'sla_warning');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.data).toMatchObject({ clock: 'first_response', late: false });
    expect(await db.notification.count({ where: { userId: agent.id, type: 'sla_warning' } })).toBe(1);

    await advanceClock(db, 12 * MIN);
    await fireAllDue(prismas);
    await fireAllDue(prismas);
    const breaches = await events(ticket.id, 'sla_breached');
    expect(breaches).toHaveLength(1);
    expect(await db.notification.count({ where: { userId: lead.id, type: 'sla_breached' } })).toBe(1);
    expect(await db.outboundEmail.count({ where: { kind: 'escalation', toAddress: 'lead@x' } })).toBe(1);
    const t = await db.ticket.findUniqueOrThrow({ where: { id: ticket.id } });
    expect(t.frMet).toBe(false);
  });

  it('#13: worker down for 2 hours → missed warnings and breaches are caught up once, marked late', async () => {
    const team = await makeTeam(db, 'Down');
    await routeAllTo(db, team.id, 'urgent');
    await makeAgent(db, 'lead@x', [team.id], { role: 'lead', onShift: false });
    const tickets = [];
    for (let i = 0; i < 5; i++) tickets.push((await newTicket(db, `d${i}@example.com`)).ticket);
    await advanceClock(db, 2 * H);
    await fireAllDue(prismas);
    await fireAllDue(prismas);
    for (const t of tickets) {
      const w = await events(t.id, 'sla_warning');
      const b = await events(t.id, 'sla_breached');
      // first response (1 h): warning + breach. Resolution (4 h): 80 % = 3 h 12 min, not yet
      expect(w).toHaveLength(1);
      expect(b).toHaveLength(1);
      expect(w[0]!.data).toMatchObject({ late: true });
      expect(w[0]!.id).toBeLessThan(b[0]!.id);
    }
    expect(await dueSlaTickets(db)).toEqual([]);
  });

  it('#5: two hours in waiting_customer move the resolution deadline by exactly two hours', async () => {
    const team = await makeTeam(db, 'Pause');
    await routeAllTo(db, team.id, 'high');
    const agent = await makeAgent(db, 'a@x', [team.id]);
    const { ticket } = await newTicket(db);
    const before = ticket.resDueAt!.getTime();
    const actor = { kind: 'agent' as const, userId: agent.id };
    await advanceClock(db, 30 * MIN);
    await run(db, async (ctx) => applyStatus(ctx, await lockTicket(ctx, ticket.id), 'waiting_customer', actor));
    const paused = await db.ticket.findUniqueOrThrow({ where: { id: ticket.id } });
    expect(paused.resDueAt).toBeNull();
    expect(paused.slaPausedAt).not.toBeNull();

    await advanceClock(db, 2 * H);
    const { value } = await inTx(db, (ctx) => customerWebReply(ctx, ticket.id, 'Ось відповідь'));
    expect(value.ticket.status).toBe('open');
    expect(value.ticket.resDueAt!.getTime() - before).toBe(2 * H);
  });

  it('priority and team changes recompute from the creation time by the new rules', async () => {
    const kyiv = await makeTeam(db, 'Kyiv');
    const office = await makeTeam(db, 'Office', {
      timezone: 'Europe/Warsaw',
      weekly: [[{ start: '09:00', end: '17:00' }], [{ start: '09:00', end: '17:00' }], [{ start: '09:00', end: '17:00' }], [{ start: '09:00', end: '17:00' }], [{ start: '09:00', end: '17:00' }], [], []],
    });
    await routeAllTo(db, kyiv.id, 'normal');
    const lead = await makeAgent(db, 'lead@x', [kyiv.id, office.id], { role: 'lead' });
    const actor = { kind: 'lead' as const, userId: lead.id };
    const { ticket } = await newTicket(db);
    expect(ticket.frDueAt!.getTime() - ticket.createdAt.getTime()).toBe(8 * H);
    await advanceClock(db, 10 * MIN);
    const urgent = await run(db, (ctx) => changePriority(ctx, ticket.id, 'urgent', actor));
    expect(urgent.frDueAt!.getTime() - ticket.createdAt.getTime()).toBe(H);
    const moved = await run(db, (ctx) => changeTeam(ctx, ticket.id, office.id, actor));
    expect(moved.frDueAt!.getTime() - ticket.createdAt.getTime()).toBe(H); // urgent ignores calendars
    const normal = await run(db, (ctx) => changePriority(ctx, ticket.id, 'normal', actor));
    // office hours now: 8 working hours from creation in Warsaw business time — never sooner than wall-clock 8 h
    expect(normal.frDueAt!.getTime() - ticket.createdAt.getTime()).toBeGreaterThanOrEqual(8 * H);
    const history = await db.ticketEvent.findMany({ where: { ticketId: ticket.id, type: { in: ['priority_changed', 'team_changed'] } } });
    expect(history.map((e) => e.type)).toEqual(['priority_changed', 'team_changed', 'team_changed', 'priority_changed']);
  });
});
