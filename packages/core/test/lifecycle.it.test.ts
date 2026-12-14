import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { inTx } from '../src/db';
import { answerSurvey, getSurvey } from '../src/surveys';
import { autocloseTicket, dueAutocloses } from '../src/sweeps';
import { customerWebReply } from '../src/customer';
import { applyStatus, lockTicket } from '../src/tickets/core';
import { replyAndRelease } from './flows';
import { advanceClock, clients, drain, expectCountersConsistent, H, makeAgent, makeTeam, newTicket, rejects, resetDb, routeAllTo, run } from './helpers';

const prismas = clients(3, 8);
const db = prismas[0]!;
afterAll(() => Promise.all(prismas.map((c) => c.$disconnect())));
beforeEach(() => resetDb(db));

async function autocloseAll() {
  await Promise.all(prismas.map(async (p) => {
    for (const id of await dueAutocloses(p)) await inTx(p, (ctx) => autocloseTicket(ctx, id));
  }));
}

function surveyToken(body: string): string {
  return /\/survey\/([A-Za-z0-9_-]+)/.exec(body)![1]!;
}

describe('resolved → closed → survey', () => {
  it('closes after 3 quiet days exactly once, sends one survey; rating can change for 7 days', async () => {
    const team = await makeTeam(db, 'Life');
    await routeAllTo(db, team.id);
    const agent = await makeAgent(db, 'a@x', [team.id]);
    const { ticket } = await newTicket(db);
    await drain(db, team.id);
    await replyAndRelease(db, ticket.id, agent.id, 'Готово', 'resolved');
    expect((await db.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).status).toBe('resolved');

    await advanceClock(db, 71 * H);
    await autocloseAll();
    expect((await db.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).status).toBe('resolved');
    await advanceClock(db, 2 * H);
    await autocloseAll();
    await autocloseAll();
    const closed = await db.ticket.findUniqueOrThrow({ where: { id: ticket.id } });
    expect(closed.status).toBe('closed');
    expect(await db.ticketEvent.count({ where: { ticketId: ticket.id, type: 'status_changed', data: { path: ['to'], equals: 'closed' } } })).toBe(1);
    const mails = await db.outboundEmail.findMany({ where: { kind: 'survey' } });
    expect(mails).toHaveLength(1);

    const token = surveyToken(mails[0]!.textBody);
    expect((await getSurvey(db, token)).rating).toBeNull();
    await answerSurvey(db, token, 2, 'повільно');
    await advanceClock(db, 6 * 24 * H);
    expect((await answerSurvey(db, token, 5, 'передумав')).rating).toBe(5);
    await advanceClock(db, 2 * 24 * H);
    expect((await rejects(answerSurvey(db, token, 1, null))).code).toBe('SURVEY_EXPIRED');
    expect((await db.survey.findFirstOrThrow()).rating).toBe(5);
  });

  it('a customer reply during the quiet period reopens and cancels auto-close', async () => {
    const team = await makeTeam(db, 'Reopen');
    await routeAllTo(db, team.id);
    const agent = await makeAgent(db, 'a@x', [team.id]);
    const { ticket } = await newTicket(db);
    await drain(db, team.id);
    await replyAndRelease(db, ticket.id, agent.id, 'Готово', 'resolved');
    await advanceClock(db, 24 * H);
    await run(db, (ctx) => customerWebReply(ctx, ticket.id, 'не допомогло'));
    await advanceClock(db, 72 * H);
    await autocloseAll();
    const t = await db.ticket.findUniqueOrThrow({ where: { id: ticket.id } });
    expect(t.status).toBe('open');
    expect(t.autocloseAt).toBeNull();
  });

  it('a reopened ticket returns to its agent, or to the queue if the agent is full now', async () => {
    const team = await makeTeam(db, 'Full');
    await routeAllTo(db, team.id);
    const agent = await makeAgent(db, 'a@x', [team.id], { max: 1 });
    const { ticket } = await newTicket(db, 'one@example.com');
    await drain(db, team.id);
    await replyAndRelease(db, ticket.id, agent.id, 'Готово', 'resolved');
    await newTicket(db, 'two@example.com');
    await drain(db, team.id); // the freed slot is taken by the new ticket
    const res = await run(db, (ctx) => customerWebReply(ctx, ticket.id, 'знову'));
    expect(res.ticket.status).toBe('open');
    expect(res.ticket.assigneeId).toBeNull();
    await expectCountersConsistent(db);
  });

  it('status table: invalid transitions are refused with INVALID_TRANSITION', async () => {
    const team = await makeTeam(db, 'Table');
    await routeAllTo(db, team.id);
    const agent = await makeAgent(db, 'a@x', [team.id]);
    const { ticket } = await newTicket(db);
    const err = await rejects(run(db, async (ctx) => applyStatus(ctx, await lockTicket(ctx, ticket.id), 'closed', { kind: 'agent', userId: agent.id })));
    expect(err.code).toBe('INVALID_TRANSITION');
  });
});
