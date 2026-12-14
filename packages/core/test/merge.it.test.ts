import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { mergeTickets } from '../src/merge';
import { resolveAccessToken, createAccessToken } from '../src/access';
import { clients, expectCountersConsistent, drain, makeAgent, makeTeam, newTicket, rejects, resetDb, routeAllTo, run } from './helpers';

const prismas = clients(3, 8);
const db = prismas[0]!;
afterAll(() => Promise.all(prismas.map((c) => c.$disconnect())));
beforeEach(() => resetDb(db));

describe('invariant 7: merge', () => {
  it('#11: A→B and B→A at the same time → one merge, no cycle, no message lost', async () => {
    const team = await makeTeam(db, 'Merge');
    await routeAllTo(db, team.id);
    const lead = await makeAgent(db, 'lead@x', [team.id], { role: 'lead' });
    await makeAgent(db, 'a@x', [team.id]);
    const actor = { kind: 'lead' as const, userId: lead.id };
    for (let round = 0; round < 25; round++) {
      const A = (await newTicket(db, `same${round}@example.com`, 'перше')).ticket;
      const B = (await newTicket(db, `same${round}@example.com`, 'друге')).ticket;
      await drain(db, team.id);
      const before = await db.message.count({ where: { ticketId: { in: [A.id, B.id] } } });
      const res = await Promise.allSettled([
        run(prismas[1]!, (ctx) => mergeTickets(ctx, A.id, B.id, actor)),
        run(prismas[2]!, (ctx) => mergeTickets(ctx, B.id, A.id, actor)),
      ]);
      expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = res.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect((rejected.reason as { code: string }).code).toBe('MERGE_NOT_ALLOWED');
      const [a, b] = await Promise.all([A, B].map((t) => db.ticket.findUniqueOrThrow({ where: { id: t.id } })));
      const merged = [a!, b!].filter((t) => t.mergedIntoId !== null);
      expect(merged).toHaveLength(1);
      const main = merged[0]!.id === a!.id ? b! : a!;
      expect(main.mergedIntoId).toBeNull();
      expect(merged[0]!.status).toBe('closed');
      expect(await db.message.count({ where: { ticketId: main.id } })).toBe(before);
      expect(await db.message.count({ where: { ticketId: merged[0]!.id } })).toBe(0);
    }
    await expectCountersConsistent(db);
  });

  it('only one customer; a merged ticket cannot be merged again; its link stops working', async () => {
    const team = await makeTeam(db, 'Rules');
    await routeAllTo(db, team.id);
    const lead = await makeAgent(db, 'lead@x', [team.id], { role: 'lead' });
    const actor = { kind: 'lead' as const, userId: lead.id };
    const A = (await newTicket(db, 'one@example.com')).ticket;
    const B = (await newTicket(db, 'one@example.com')).ticket;
    const C = (await newTicket(db, 'one@example.com')).ticket;
    const other = (await newTicket(db, 'other@example.com')).ticket;
    expect((await rejects(run(db, (ctx) => mergeTickets(ctx, A.id, other.id, actor)))).code).toBe('MERGE_NOT_ALLOWED');

    const link = await run(db, (ctx) => createAccessToken(ctx, A.id));
    expect((await resolveAccessToken(db, link)).ticketId).toBe(A.id);
    await run(db, (ctx) => mergeTickets(ctx, A.id, B.id, actor));
    expect((await rejects(resolveAccessToken(db, link))).code).toBe('TICKET_MERGED');
    expect((await rejects(run(db, (ctx) => mergeTickets(ctx, A.id, C.id, actor)))).code).toBe('MERGE_NOT_ALLOWED');
    expect((await rejects(run(db, (ctx) => mergeTickets(ctx, C.id, A.id, actor)))).code).toBe('MERGE_NOT_ALLOWED');

    // B (with A inside) merged into C: chains are flattened, A now points at C directly
    await run(db, (ctx) => mergeTickets(ctx, B.id, C.id, actor));
    expect((await db.ticket.findUniqueOrThrow({ where: { id: A.id } })).mergedIntoId).toBe(C.id);
    expect(await db.message.count({ where: { ticketId: C.id } })).toBe(3);
    const history = await db.ticketEvent.findMany({ where: { ticketId: C.id, type: 'merged_from' } });
    expect(history).toHaveLength(1);
    // no survey is sent for a merged duplicate
    expect(await db.survey.count()).toBe(0);
  });
});
