import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { inTx } from '../src/db';
import { addAgentMessage, cancelReply, dueReplies, releaseReply } from '../src/replies';
import { customerWebReply } from '../src/customer';
import { advanceClock, clients, drain, makeAgent, makeTeam, MIN, newTicket, rejects, resetDb, routeAllTo, run } from './helpers';

const prismas = clients(4, 8);
const db = prismas[0]!;
afterAll(() => Promise.all(prismas.map((c) => c.$disconnect())));
beforeEach(() => resetDb(db));

async function setup() {
  const team = await makeTeam(db, 'Replies');
  await routeAllTo(db, team.id);
  const a = await makeAgent(db, 'a@x', [team.id]);
  const b = await makeAgent(db, 'b@x', [team.id]);
  const { ticket } = await newTicket(db);
  await drain(db, team.id);
  return { a, b, ticket };
}

const reply = (ticketId: number, userId: number, lastSeen: number | null, confirm = false) =>
  run(db, (ctx) => addAgentMessage(ctx, { ticketId, kind: 'reply', body: `reply by ${userId}`, lastSeenMessageId: lastSeen, confirm }, { kind: 'agent', userId }));

async function releaseAllDue(): Promise<void> {
  await Promise.all(
    prismas.map(async (p) => {
      const ids = await run(p, (ctx) => dueReplies(ctx));
      for (const id of ids) await inTx(p, (ctx) => releaseReply(ctx, id));
    }),
  );
}

describe('invariant 5: undo send', () => {
  it('#10: cancelled at 9.9 s → never sent; the release after the window does nothing', async () => {
    const { a, ticket } = await setup();
    const msg = await reply(ticket.id, a.id, ticket.lastPublicMessageId);
    await advanceClock(db, 9_900);
    expect((await releaseAllDue(), await db.message.findUniqueOrThrow({ where: { id: msg.id } })).deliveryStatus).toBe('scheduled');
    const cancelled = await run(db, (ctx) => cancelReply(ctx, msg.id, { kind: 'agent', userId: a.id }));
    expect(cancelled.deliveryStatus).toBe('cancelled');
    await advanceClock(db, 60_000);
    await releaseAllDue();
    expect((await db.message.findUniqueOrThrow({ where: { id: msg.id } })).deliveryStatus).toBe('cancelled');
    expect(await db.outboundEmail.count({ where: { kind: 'reply' } })).toBe(0);
    expect((await db.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).firstResponseAt).toBeNull();
  });

  it('after the window: cancel fails with ALREADY_SENT, the reply is released exactly once by 4 concurrent workers', async () => {
    const { a, ticket } = await setup();
    const msg = await reply(ticket.id, a.id, ticket.lastPublicMessageId);
    await advanceClock(db, 10_000);
    const [, , cancel] = await Promise.allSettled([
      releaseAllDue(),
      releaseAllDue(),
      run(prismas[2]!, (ctx) => cancelReply(ctx, msg.id, { kind: 'agent', userId: a.id })),
    ]);
    expect(cancel.status === 'rejected' && (cancel.reason as { code: string }).code).toBe('ALREADY_SENT');
    expect(await db.outboundEmail.count({ where: { kind: 'reply', messageId: msg.id } })).toBe(1);
    const t = await db.ticket.findUniqueOrThrow({ where: { id: ticket.id } });
    expect(t.firstResponseAt).not.toBeNull();
    expect(t.status).toBe('open');
  });

  it('cancel and release racing on the same row: exactly one wins, every time', async () => {
    const { a, ticket } = await setup();
    for (let i = 0; i < 20; i++) {
      const msg = await reply(ticket.id, a.id, null, true);
      // half the rounds race inside the window, half right at its end
      await advanceClock(db, i % 2 ? 9_999 : 10_000);
      await Promise.allSettled([
        run(prismas[1]!, (ctx) => cancelReply(ctx, msg.id, { kind: 'agent', userId: a.id })),
        inTx(prismas[2]!, (ctx) => releaseReply(ctx, msg.id)),
      ]);
      const m = await db.message.findUniqueOrThrow({ where: { id: msg.id } });
      const mails = await db.outboundEmail.count({ where: { messageId: msg.id } });
      expect(m.deliveryStatus).toBe(i % 2 ? 'cancelled' : 'sent');
      expect(mails).toBe(i % 2 ? 0 : 1);
      await advanceClock(db, MIN);
      await releaseAllDue();
      expect(await db.outboundEmail.count({ where: { messageId: msg.id } })).toBe(mails);
    }
  });
});

describe('invariant 6: concurrent replies', () => {
  it('two agents answer at once: one goes through, the other is warned and needs to confirm', async () => {
    const { a, b, ticket } = await setup();
    const seen = ticket.lastPublicMessageId;
    const results = await Promise.allSettled([
      run(prismas[1]!, (ctx) => addAgentMessage(ctx, { ticketId: ticket.id, kind: 'reply', body: 'A', lastSeenMessageId: seen, confirm: false }, { kind: 'agent', userId: a.id })),
      run(prismas[2]!, (ctx) => addAgentMessage(ctx, { ticketId: ticket.id, kind: 'reply', body: 'B', lastSeenMessageId: seen, confirm: false }, { kind: 'agent', userId: b.id })),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const warned = results.filter((r) => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(warned).toHaveLength(1);
    const err = (warned[0] as PromiseRejectedResult).reason as { code: string; details: { messages: { body: string }[]; lastMessageId: number } };
    expect(err.code).toBe('TICKET_HAS_NEW_MESSAGES');
    expect(err.details.messages).toHaveLength(1);
    // without confirmation nothing was written
    expect(await db.message.count({ where: { ticketId: ticket.id, kind: 'reply' } })).toBe(1);
    // the second agent reads it and confirms
    const loser = ok[0]!.status === 'fulfilled' && (ok[0] as PromiseFulfilledResult<{ authorUserId: number }>).value.authorUserId === a.id ? b : a;
    await reply(ticket.id, loser.id, err.details.lastMessageId);
    expect(await db.message.count({ where: { ticketId: ticket.id, kind: 'reply' } })).toBe(2);
  });

  it('a customer message arriving while the agent types also needs confirmation; notes never do', async () => {
    const { a, ticket } = await setup();
    await run(db, (ctx) => customerWebReply(ctx, ticket.id, 'ще одне питання'));
    const err = await rejects(reply(ticket.id, a.id, ticket.lastPublicMessageId));
    expect(err.code).toBe('TICKET_HAS_NEW_MESSAGES');
    const note = await run(db, (ctx) =>
      addAgentMessage(ctx, { ticketId: ticket.id, kind: 'note', body: 'внутрішнє', lastSeenMessageId: ticket.lastPublicMessageId, confirm: false }, { kind: 'agent', userId: a.id }),
    );
    expect(note.kind).toBe('note');
    expect(note.deliveryStatus).toBeNull();
  });
});
