import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { formatTicketRef, parseTicketRef } from '@helpdesk/shared';
import { inTx } from '../src/db';
import { canonicalJobKey, recordJobFailure } from '../src/jobs';
import { INBOUND_MAX_ATTEMPTS, ingestInbound, InboundMail, markInboundFailed, processInbound, unprocessedInbound } from '../src/mail/inbound';
import { mergeTickets } from '../src/merge';
import { applyStatus, lockTicket } from '../src/tickets/core';
import { replyAndRelease } from './flows';
import { advanceClock, clients, drain, H, makeAgent, makeTeam, resetDb, routeAllTo, run } from './helpers';

const prismas = clients(4, 8);
const db = prismas[0]!;
afterAll(() => Promise.all(prismas.map((c) => c.$disconnect())));
beforeEach(() => resetDb(db));

let seq = 0;
function mail(over: Partial<InboundMail> = {}): InboundMail {
  seq++;
  return {
    messageId: `<m${seq}.${Date.now()}@customer.example>`,
    from: 'olena@customer.example',
    fromName: 'Олена',
    to: 'support@support.local',
    subject: 'Не працює оплата',
    headers: {},
    text: 'Добрий день! Не проходить оплата карткою.',
    ...over,
  };
}

async function deliver(m: InboundMail, copies = 1) {
  const ids = await Promise.all(Array.from({ length: copies }, (_, i) => ingestInbound(prismas[i % prismas.length]!, m)));
  const id = ids[0]!.id;
  const results = await Promise.all(prismas.map((p) => inTx(p, (ctx) => processInbound(ctx, id))));
  return { id, ingests: ids, result: results[0]!.value };
}

async function setup() {
  const team = await makeTeam(db, 'Mail');
  await routeAllTo(db, team.id);
  const agent = await makeAgent(db, 'a@x', [team.id]);
  return { team, agent };
}

describe('invariant 4: a mail counts once', () => {
  it('the same mail delivered 6 times at once to 4 processes → one inbound row, one ticket, one message', async () => {
    await setup();
    const m = mail();
    const { ingests, result } = await deliver(m, 6);
    expect(new Set(ingests.map((i) => i.id)).size).toBe(1);
    expect(ingests.filter((i) => !i.duplicate)).toHaveLength(1);
    expect(result.outcome).toBe('new_ticket');
    expect(await db.ticket.count()).toBe(1);
    expect(await db.message.count()).toBe(1);
    // and later redeliveries are still no-ops
    const again = await ingestInbound(db, m);
    expect(again.duplicate).toBe(true);
    expect(await db.outboundEmail.count({ where: { kind: 'ack' } })).toBe(1);
  });

  it('without a Message-ID the content hash deduplicates', async () => {
    await setup();
    const m = mail({ messageId: null, headers: { date: 'Mon, 18 Jan 2027 10:00:00 +0200' } });
    await deliver(m, 3);
    expect(await db.inboundEmail.count()).toBe(1);
  });

  it('a crash before commit leaves the mail unprocessed and the sweeper finds it; nothing half-written', async () => {
    await setup();
    const { id } = await ingestInbound(db, mail());
    await expect(
      inTx(db, async (ctx) => {
        await processInbound(ctx, id);
        throw new Error('kill -9');
      }),
    ).rejects.toThrow('kill -9');
    expect(await db.ticket.count()).toBe(0);
    expect(await unprocessedInbound(db)).toEqual([id]);
    await inTx(db, (ctx) => processInbound(ctx, id));
    expect(await unprocessedInbound(db)).toEqual([]);
    expect(await db.message.count()).toBe(1);
  });
});

describe('threading', () => {
  it('e2e flow in the core: mail → ticket → reply mail → customer answers by mail → same ticket', async () => {
    const { team, agent } = await setup();
    const first = await deliver(mail());
    await drain(db, team.id);
    const ticketId = first.result.ticketId!;
    await replyAndRelease(db, ticketId, agent.id, 'Перевірте, будь ласка, ще раз');
    const out = await db.outboundEmail.findFirstOrThrow({ where: { kind: 'reply' } });
    expect(out.subject).toContain('[#HD-');
    expect(out.inReplyTo).toBe(first.ingests[0] && (await db.inboundEmail.findUniqueOrThrow({ where: { id: first.id } })).messageId);

    const answer = await deliver(mail({ subject: `Re: ${out.subject}`, inReplyTo: out.smtpMessageId, references: [out.smtpMessageId], text: 'Тепер працює' }));
    expect(answer.result).toEqual({ outcome: 'reply', ticketId });
    expect(await db.ticket.count()).toBe(1);
    // the ticket number in the subject alone also works
    const bySubject = await deliver(mail({ subject: `Re: Re: ... [#HD-${String(ticketId).padStart(6, '0')}]`, text: 'І ще' }));
    expect(bySubject.result.ticketId).toBe(ticketId);
  });

  it('#9: an answer to a half-year-old mail of a closed ticket opens a new ticket linked to the old one', async () => {
    const { team, agent } = await setup();
    const first = await deliver(mail());
    await drain(db, team.id);
    const oldId = first.result.ticketId!;
    await replyAndRelease(db, oldId, agent.id, 'Готово', 'resolved');
    await run(db, async (ctx) => applyStatus(ctx, await lockTicket(ctx, oldId), 'closed', { kind: 'system', userId: null }));
    const out = await db.outboundEmail.findFirstOrThrow({ where: { kind: 'reply' } });
    await advanceClock(db, 183 * 24 * H);
    const late = await deliver(mail({ subject: `Re: ${out.subject}`, inReplyTo: out.smtpMessageId, text: 'Знову не працює' }));
    expect(late.result.outcome).toBe('followup_ticket');
    const followup = await db.ticket.findUniqueOrThrow({ where: { id: late.result.ticketId! } });
    expect(followup.id).not.toBe(oldId);
    expect(followup.parentTicketId).toBe(oldId);
    // the follow-up carries only its own number: a later reply without headers cannot hit the old ticket
    expect(followup.subject).not.toContain(formatTicketRef(oldId));
    const ack = await db.outboundEmail.findFirstOrThrow({ where: { kind: 'ack', ticketId: followup.id } });
    expect(parseTicketRef(ack.subject)).toBe(followup.id);
    expect((await db.ticket.findUniqueOrThrow({ where: { id: oldId } })).status).toBe('closed');
  });

  it('a reply to a resolved ticket reopens it', async () => {
    const { team, agent } = await setup();
    const first = await deliver(mail());
    await drain(db, team.id);
    await replyAndRelease(db, first.result.ticketId!, agent.id, 'Вирішено', 'resolved');
    const out = await db.outboundEmail.findFirstOrThrow({ where: { kind: 'reply' } });
    const again = await deliver(mail({ inReplyTo: out.smtpMessageId, text: 'Ні, не вирішено' }));
    expect(again.result.outcome).toBe('reopened');
    const t = await db.ticket.findUniqueOrThrow({ where: { id: first.result.ticketId! } });
    expect(t.status).toBe('open');
    expect(t.assigneeId).toBe(agent.id);
  });

  it('after a merge, an answer in the duplicate’s old thread lands in the main ticket', async () => {
    const { team } = await setup();
    const lead = await makeAgent(db, 'lead@x', [team.id], { role: 'lead' });
    const dup = await deliver(mail({ subject: 'Дубль' }));
    const main = await deliver(mail({ subject: 'Основний' }));
    const ack = await db.outboundEmail.findFirstOrThrow({ where: { kind: 'ack', ticketId: dup.result.ticketId! } });
    await run(db, (ctx) => mergeTickets(ctx, dup.result.ticketId!, main.result.ticketId!, { kind: 'lead', userId: lead.id }));
    const answer = await deliver(mail({ inReplyTo: ack.smtpMessageId, text: 'відповідь у старий лист' }));
    expect(answer.result).toEqual({ outcome: 'reply', ticketId: main.result.ticketId });
    // the customer's own first mail id was moved too
    const own = await deliver(mail({ inReplyTo: (await db.inboundEmail.findUniqueOrThrow({ where: { id: dup.id } })).messageId, text: 'ще' }));
    expect(own.result.ticketId).toBe(main.result.ticketId);
  });

  it('a stranger quoting our Message-ID does not get into someone else’s ticket', async () => {
    await setup();
    const first = await deliver(mail());
    const ack = await db.outboundEmail.findFirstOrThrow({ where: { kind: 'ack' } });
    const intruder = await deliver(mail({ from: 'mallory@evil.example', inReplyTo: ack.smtpMessageId }));
    expect(intruder.result.outcome).toBe('new_ticket');
    expect(intruder.result.ticketId).not.toBe(first.result.ticketId);
  });
});

describe('auto-replies and bounces', () => {
  it.each([
    ['Auto-Submitted', { 'auto-submitted': 'auto-replied' }, 'Re: x', 'olena@customer.example', 'auto_reply'],
    ['out of office subject', {}, 'Out of office: back Monday', 'olena@customer.example', 'auto_reply'],
    ['DSN', { 'content-type': 'multipart/report; report-type=delivery-status' }, 'Undelivered Mail Returned to Sender', 'mailer-daemon@mx.example', 'bounce'],
    ['Precedence', { precedence: 'auto_reply' }, 'Re: x', 'olena@customer.example', 'auto_reply'],
  ])('%s: neither reopens nor creates a ticket', async (_n, headers, subject, from, kind) => {
    const { team, agent } = await setup();
    const first = await deliver(mail());
    await drain(db, team.id);
    await replyAndRelease(db, first.result.ticketId!, agent.id, 'Вирішено', 'resolved');
    const out = await db.outboundEmail.findFirstOrThrow({ where: { kind: 'reply' } });
    const res = await deliver(mail({ headers: headers as Record<string, string>, subject, from, inReplyTo: out.smtpMessageId }));
    expect(res.result.outcome).toBe(kind);
    expect(await db.ticket.count()).toBe(1);
    expect((await db.ticket.findUniqueOrThrow({ where: { id: first.result.ticketId! } })).status).toBe('resolved');
    expect(await db.message.count({ where: { kind: 'customer' } })).toBe(1);
    const unrelated = await deliver(mail({ headers: headers as Record<string, string>, subject, from, messageId: '<other@x>' }));
    expect(unrelated.result.outcome).toBe(kind);
    expect(await db.ticket.count()).toBe(1);
  });
});

describe('failed inbound mail for the administrator', () => {
  it('is listed once although BullMQ and the row counter both report it; an admin retry starts the count again', async () => {
    const { id } = await ingestInbound(db, mail({ messageId: '<poison@x>' }));
    // BullMQ ran out of attempts first (its job id after an admin retry has a suffix)
    expect(await recordJobFailure(db, { queue: 'inbound', jobName: 'process', jobKey: canonicalJobKey(`inbound-${id}-retry-17`), payload: { inboundId: id }, error: 'boom', attempts: 8 })).toBe(true);
    for (let i = 0; i < INBOUND_MAX_ATTEMPTS; i++) await markInboundFailed(db, id, 'boom');
    expect(await db.jobFailure.count({ where: { jobKey: `inbound-${id}` } })).toBe(1);
    expect(await unprocessedInbound(db)).toEqual([]);

    // what POST /admin/job-failures/:id/retry does: resolve, reset the counter → retried and reported again
    await db.$executeRaw`UPDATE job_failures SET resolved_at = app_now()`;
    await db.$executeRaw`UPDATE inbound_emails SET attempts = 0 WHERE id = ${id}`;
    expect(await unprocessedInbound(db)).toEqual([id]);
    for (let i = 0; i < INBOUND_MAX_ATTEMPTS; i++) await markInboundFailed(db, id, 'boom again');
    expect(await db.jobFailure.count({ where: { jobKey: `inbound-${id}`, resolvedAt: null } })).toBe(1);
  });
});
