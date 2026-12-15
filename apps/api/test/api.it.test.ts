import { addAgentMessage, assignQueued, inTx, releaseReply, setClockOffset } from '@helpdesk/core';
import { Queue } from 'bullmq';
import type { Socket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { call, collect, connect, db, emitAck, login, makeTeam, makeUser, Node, resetDb, routeAllTo, sleep, startNode, until } from './helpers';

let A: Node;
let B: Node;
const sockets: Socket[] = [];

beforeAll(async () => {
  A = await startNode('api-a');
  B = await startNode('api-b');
});

afterAll(async () => {
  await Promise.all([A.app.close(), B.app.close()]);
  await db.$disconnect();
});

afterEach(() => {
  sockets.splice(0).forEach((s) => s.disconnect());
});

const track = (s: Socket) => (sockets.push(s), s);

interface World {
  teamA: number;
  teamB: number;
  agentA: number;
  agentA2: number;
  agentB: number;
  leadA: number;
  tokens: Record<'agentA' | 'agentA2' | 'agentB' | 'leadA' | 'admin', string>;
}

async function world(): Promise<World> {
  await resetDb();
  const teamA = (await makeTeam('Team A')).id;
  const teamB = (await makeTeam('Team B')).id;
  await routeAllTo(teamA);
  const agentA = (await makeUser('agent.a@helpdesk.test', [teamA])).id;
  const agentA2 = (await makeUser('agent.a2@helpdesk.test', [teamA])).id;
  const agentB = (await makeUser('agent.b@helpdesk.test', [teamB])).id;
  const leadA = (await makeUser('lead.a@helpdesk.test', [teamA], 'lead')).id;
  await makeUser('admin@helpdesk.test', [], 'admin');
  return {
    teamA,
    teamB,
    agentA,
    agentA2,
    agentB,
    leadA,
    tokens: {
      agentA: await login(A, 'agent.a@helpdesk.test'),
      agentA2: await login(B, 'agent.a2@helpdesk.test'),
      agentB: await login(A, 'agent.b@helpdesk.test'),
      leadA: await login(B, 'lead.a@helpdesk.test'),
      admin: await login(A, 'admin@helpdesk.test'),
    },
  };
}

/** Customer form → ticket; returns its id and the magic-link token from the acknowledgement mail. */
async function customerTicket(node: Node, email = 'olena@customer.test', body = 'Не проходить оплата карткою') {
  const res = await call<{ id: number; ref: string }>(node, 'POST', '/public/tickets', { body: { email, name: 'Олена', subject: 'Оплата', body } });
  expect(res.status).toBe(201);
  const mail = await db.outboundEmail.findFirstOrThrow({ where: { ticketId: res.body.id }, orderBy: { id: 'asc' } });
  const token = /\/t\/([A-Za-z0-9_-]+)/.exec(mail.textBody)![1]!;
  return { id: res.body.id, ref: res.body.ref, token };
}

async function assignTo(ticketId: number, userId: number) {
  await db.$executeRaw`UPDATE tickets SET assignee_id = ${userId}, assigned_at = now(), queued_at = NULL WHERE id = ${ticketId}`;
}

describe('errors: one envelope everywhere, never a bare 500', () => {
  beforeAll(world);

  it('unknown route, bad JSON, invalid fields, bad ids, no session', async () => {
    const notFound = await call(A, 'GET', '/nope');
    expect(notFound.status).toBe(404);
    expect(notFound.body).toMatchObject({ error: { code: 'NOT_FOUND' }, requestId: expect.any(String) });

    const badJson = await call(A, 'POST', '/auth/login', { raw: '{"email":' });
    expect(badJson.status).toBe(400);
    expect(badJson.body).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });

    const invalid = await call<{ error: { details: { issues: { path: string }[] } } }>(A, 'POST', '/auth/login', { body: { email: 'not-an-email' } });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.details.issues.map((i) => i.path).sort()).toEqual(['email', 'password']);

    const token = await login(A, 'agent.a@helpdesk.test');
    const badId = await call(A, 'GET', '/tickets/abc', { token });
    expect(badId.status).toBe(400);
    const missing = await call(A, 'GET', '/tickets/999999', { token });
    expect(missing.status).toBe(404);
    expect(missing.body).toMatchObject({ error: { code: 'NOT_FOUND' } });

    const anon = await call(A, 'GET', '/tickets/queue');
    expect(anon.status).toBe(401);
    expect(anon.body).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });

    const wrong = await call(A, 'POST', '/auth/login', { body: { email: 'agent.a@helpdesk.test', password: 'nope' } });
    expect(wrong.status).toBe(401);

    const query = await call(A, 'GET', '/tickets/queue?scope=everything', { token });
    expect(query.status).toBe(400);
    expect(JSON.stringify(query.body)).toContain('scope');
  });

  it('the request id is echoed in the header and the body', async () => {
    const res = await call<{ requestId: string }>(A, 'GET', '/nope', { headers: { 'x-request-id': 'req-123456' } });
    expect(res.headers.get('x-request-id')).toBe('req-123456');
    expect(res.body.requestId).toBe('req-123456');
  });
});

describe('access rules (REST and sockets)', () => {
  let w: World;
  beforeEach(async () => {
    w = await world();
  });

  it('agents see their teams, leads manage their team, admins everything', async () => {
    const t = await customerTicket(A);
    expect((await call(A, 'GET', `/tickets/${t.id}`, { token: w.tokens.agentA })).status).toBe(200);
    expect((await call(B, 'GET', `/tickets/${t.id}`, { token: w.tokens.agentB })).body).toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect((await call(A, 'POST', `/tickets/${t.id}/take`, { token: w.tokens.agentB })).status).toBe(403);
    expect((await call(A, 'GET', `/tickets/${t.id}`, { token: w.tokens.admin })).status).toBe(200);

    expect((await call(A, 'GET', '/dashboard', { token: w.tokens.agentA })).status).toBe(403);
    expect((await call(A, 'GET', '/dashboard', { token: w.tokens.leadA })).status).toBe(200);
    expect((await call(A, 'GET', `/dashboard?teamId=${w.teamB}`, { token: w.tokens.leadA })).status).toBe(403);
    expect((await call(A, 'GET', '/admin/agents', { token: w.tokens.leadA })).status).toBe(403);
    expect((await call(A, 'GET', '/admin/agents', { token: w.tokens.admin })).status).toBe(200);

    const search = await call<{ items: unknown[] }>(A, 'GET', `/tickets/search?q=${encodeURIComponent(t.ref)}`, { token: w.tokens.agentB });
    expect(search.body.items).toHaveLength(0);
    const own = await call<{ items: { id: number }[] }>(A, 'GET', `/tickets/search?q=${encodeURIComponent(t.ref)}`, { token: w.tokens.agentA });
    expect(own.body.items.map((i) => i.id)).toEqual([t.id]);
  });

  it('the customer never sees notes or unsent replies; the link opens only its own ticket', async () => {
    const t = await customerTicket(A);
    const other = await customerTicket(A, 'someone@else.test');
    await assignTo(t.id, w.agentA);
    const note = await call(A, 'POST', `/tickets/${t.id}/messages`, { token: w.tokens.agentA, body: { kind: 'note', body: 'ВНУТРІШНЄ: клієнт VIP', lastSeenMessageId: null } });
    expect(note.status).toBe(201);
    const reply = await call<{ id: number; deliveryStatus: string }>(A, 'POST', `/tickets/${t.id}/messages`, {
      token: w.tokens.agentA,
      body: { kind: 'reply', body: 'Перевірте, будь ласка, ще раз', lastSeenMessageId: null, confirm: true },
    });
    expect(reply.body.deliveryStatus).toBe('scheduled');

    const before = await call<{ messages: { body: string }[] }>(A, 'GET', `/public/t/${t.token}`);
    expect(before.body.messages.map((m) => m.body)).toEqual(['Не проходить оплата карткою']);

    await setClockOffset(db, 11_000);
    await inTx(db, (ctx) => releaseReply(ctx, reply.body.id));
    const after = await call<{ messages: { body: string; author: { id: number | null } }[] }>(A, 'GET', `/public/t/${t.token}`);
    expect(after.body.messages.map((m) => m.body)).toEqual(['Не проходить оплата карткою', 'Перевірте, будь ласка, ще раз']);
    expect(JSON.stringify(after.body)).not.toContain('ВНУТРІШНЄ');
    expect(after.body.messages[1]!.author.id).toBeNull(); // no staff ids

    // the link of one ticket cannot fetch attachments or messages of another
    const foreign = await db.message.findFirstOrThrow({ where: { ticketId: other.id } });
    expect((await call(A, 'GET', `/public/t/${t.token}/attachments/${foreign.id}`)).status).toBe(404);
    expect((await call(A, 'GET', '/public/t/not-a-real-token-but-long-enough')).status).toBe(404);
  });

  it('after a merge the duplicate link stops working, over REST and sockets', async () => {
    const first = await customerTicket(A);
    const second = await customerTicket(A);
    const merged = await call(A, 'POST', `/tickets/${first.id}/merge`, { token: w.tokens.agentA, body: { intoTicketId: second.id } });
    expect(merged.status).toBe(200);
    const res = await call(A, 'GET', `/public/t/${first.token}`);
    expect(res.status).toBe(410);
    expect(res.body).toMatchObject({ error: { code: 'TICKET_MERGED' } });
    await expect(connect(B, { portalToken: first.token })).rejects.toMatchObject({ code: 'TICKET_MERGED' });
    expect((await call(A, 'GET', `/public/t/${second.token}`)).status).toBe(200);
  });

  it('an expired link is refused', async () => {
    const t = await customerTicket(A);
    await setClockOffset(db, 31 * 86_400_000);
    expect((await call(A, 'GET', `/public/t/${t.token}`)).body).toMatchObject({ error: { code: 'LINK_EXPIRED' } });
  });

  it('sockets: a foreign ticket cannot be joined; no session, no socket', async () => {
    const t = await customerTicket(A);
    const b = track(await connect(B, { token: w.tokens.agentB }));
    const ack = await emitAck<{ ok: boolean; error: { code: string } }>(b, 'ticket.join', { ticketId: t.id });
    expect(ack).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
    const sync = await emitAck<{ ok: boolean; error: { code: string } }>(b, 'sync', { ticketId: t.id, after: 0 });
    expect(sync).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
    await expect(connect(A, { token: 'garbage' })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });
});

describe('concurrent replies', () => {
  it('the second reply needs a confirmation; without it nothing is written', async () => {
    const w = await world();
    const t = await customerTicket(A);
    await assignTo(t.id, w.agentA);
    const first = await db.message.findFirstOrThrow({ where: { ticketId: t.id } });
    const body = (text: string) => ({ kind: 'reply', body: text, lastSeenMessageId: first.id });
    const [r1, r2] = await Promise.all([
      call(A, 'POST', `/tickets/${t.id}/messages`, { token: w.tokens.agentA, body: body('Відповідь 1') }),
      call(B, 'POST', `/tickets/${t.id}/messages`, { token: w.tokens.agentA2, body: body('Відповідь 2') }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([201, 409]);
    const conflict = (r1.status === 409 ? r1 : r2) as { body: { error: { code: string; details: { messages: { kind: string; body: string }[]; lastMessageId: number } } } };
    expect(conflict.body.error.code).toBe('TICKET_HAS_NEW_MESSAGES');
    expect(conflict.body.error.details.messages).toHaveLength(1);
    expect(conflict.body.error.details.messages[0]!.kind).toBe('reply');
    expect(await db.message.count({ where: { ticketId: t.id, kind: 'reply' } })).toBe(1);

    const loser = r1.status === 409 ? { node: A, token: w.tokens.agentA, text: 'Відповідь 1' } : { node: B, token: w.tokens.agentA2, text: 'Відповідь 2' };
    const confirmed = await call(loser.node, 'POST', `/tickets/${t.id}/messages`, {
      token: loser.token,
      body: { kind: 'reply', body: loser.text, lastSeenMessageId: conflict.body.error.details.lastMessageId, confirm: false },
    });
    expect(confirmed.status).toBe(201);
    expect(await db.message.count({ where: { ticketId: t.id, kind: 'reply' } })).toBe(2);
  });
});

describe('undo send', () => {
  it('cancelling a reply also drops its delayed release job', async () => {
    const w = await world();
    const t = await customerTicket(A);
    await assignTo(t.id, w.agentA);
    const sent = await call<{ id: number }>(A, 'POST', `/tickets/${t.id}/messages`, { token: w.tokens.agentA, body: { kind: 'reply', body: 'Помилково', lastSeenMessageId: null, confirm: true } });
    expect(sent.status).toBe(201);
    const queue = new Queue('release', { connection: { url: process.env.REDIS_URL } });
    try {
      await until(async () => (await queue.getJob(`release-${sent.body.id}`)) !== undefined, 5_000);
      const cancelled = await call<{ deliveryStatus: string }>(B, 'POST', `/messages/${sent.body.id}/cancel`, { token: w.tokens.agentA });
      expect(cancelled.status).toBe(200);
      expect(cancelled.body.deliveryStatus).toBe('cancelled');
      expect(await queue.getJob(`release-${sent.body.id}`)).toBeUndefined();
    } finally {
      await queue.close();
    }
  });
});

describe('inbound mail endpoint', () => {
  beforeAll(world);

  const mail = (id: string) => ({ messageId: id, from: 'petro@customer.test', to: 'support@support.local', subject: 'Help', text: 'Не працює', headers: {} });

  it('needs the gateway secret', async () => {
    const res = await call(A, 'POST', '/inbound/email', { body: mail('<x1@customer.test>') });
    expect(res.status).toBe(401);
  });

  it('the same mail on both api copies at once is stored once', async () => {
    const send = (n: Node) => call<{ id: number; duplicate: boolean }>(n, 'POST', '/inbound/email', { body: mail('<same@customer.test>'), headers: { 'x-inbound-secret': 'test-secret' } });
    const results = await Promise.all([send(A), send(B), send(A), send(B)]);
    expect(results.every((r) => r.status === 202)).toBe(true);
    expect(results.filter((r) => !r.body.duplicate)).toHaveLength(1);
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
    expect(await db.inboundEmail.count()).toBe(1);
  });

  it('rejects malformed mail with field errors', async () => {
    const res = await call(A, 'POST', '/inbound/email', { body: { from: 'nope' }, headers: { 'x-inbound-secret': 'test-secret' } });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('from');
  });
});

describe('live updates through both api copies', () => {
  let w: World;
  beforeEach(async () => {
    w = await world();
  });

  it('new ticket, assignment and status change reach the lead on the other copy in < 1 s; other teams get nothing', async () => {
    await db.user.update({ where: { id: w.agentA }, data: { onShift: true } });
    const lead = track(await connect(B, { token: w.tokens.leadA }));
    const agent = track(await connect(A, { token: w.tokens.agentA }));
    const outsider = track(await connect(B, { token: w.tokens.agentB }));
    const leadEvents = collect<{ type: string; ticketId: number }>(lead, 'ticket.event');
    const outsiderEvents = collect(outsider, 'ticket.event');
    const agentEvents = collect<{ type: string }>(agent, 'ticket.event');

    const t0 = Date.now();
    const t = await customerTicket(A);
    await until(() => leadEvents.some((e) => e.type === 'ticket_created' && e.ticketId === t.id), 1_000);
    expect(Date.now() - t0).toBeLessThan(1_000);

    const { effects } = await assignQueued(db, w.teamA);
    const fx = A.app.get((await import('../src/infra/effects.service')).EffectsService);
    await fx.run(effects);
    await until(() => leadEvents.some((e) => e.type === 'assigned') && agentEvents.some((e) => e.type === 'assigned'), 1_000);

    const t1 = Date.now();
    const st = await call(A, 'POST', `/tickets/${t.id}/status`, { token: w.tokens.agentA, body: { status: 'on_hold' } });
    expect(st.status).toBe(200);
    await until(() => leadEvents.some((e) => e.type === 'status_changed'), 1_000);
    expect(Date.now() - t1).toBeLessThan(1_000);

    await sleep(200);
    expect(outsiderEvents).toHaveLength(0);
  });

  it('presence: both agents see each other across copies; a closed tab disappears; typing is shown', async () => {
    const t = await customerTicket(A);
    const a = track(await connect(A, { token: w.tokens.agentA }));
    const b = track(await connect(B, { token: w.tokens.agentA2 }));
    const seenByA = collect<{ viewers: { userId: number; typing: boolean }[] }>(a, 'presence');
    await emitAck(a, 'ticket.join', { ticketId: t.id });
    const joined = await emitAck<{ ok: boolean; data: { viewers: { userId: number }[] } }>(b, 'ticket.join', { ticketId: t.id });
    expect(joined.data.viewers.map((v) => v.userId).sort()).toEqual([w.agentA, w.agentA2].sort());
    await until(() => seenByA.at(-1)?.viewers.length === 2);

    await emitAck(b, 'presence.beat', { ticketId: t.id, typing: true });
    await until(() => seenByA.at(-1)?.viewers.some((v) => v.userId === w.agentA2 && v.typing) === true);

    b.disconnect();
    await until(() => seenByA.at(-1)?.viewers.length === 1, 2_000);
    expect(seenByA.at(-1)!.viewers[0]!.userId).toBe(w.agentA);
  });

  it('test clock: anonymous callers are refused, only an admin may move it', async () => {
    const move = { body: { advanceMs: 0 } }; // a no-op move, so other tests keep their clock
    expect((await call(A, 'GET', '/test/clock')).status).toBe(401);
    expect((await call(A, 'POST', '/test/clock', move)).status).toBe(401);
    expect((await call(A, 'GET', '/test/clock', { token: w.tokens.agentA })).status).toBe(200);
    expect((await call(A, 'POST', '/test/clock', { ...move, token: w.tokens.agentA })).status).toBe(403);
    expect((await call(B, 'POST', '/test/clock', { ...move, token: w.tokens.leadA })).status).toBe(403);
    expect((await call(A, 'POST', '/test/clock', { ...move, token: w.tokens.admin })).status).toBe(200);
  });

  it('ticket.join sent right on connect, before the server has checked the session, still succeeds', async () => {
    const t = await customerTicket(A);
    const { io } = await import('socket.io-client');
    const s = track(io(A.url, { path: '/socket.io', auth: { token: w.tokens.agentA }, transports: ['websocket'], reconnection: false, forceNew: true }));
    const ack = await new Promise<{ ok: boolean; data?: { viewers: { userId: number }[] }; error?: { code: string } }>((resolve) => {
      s.once('connect', () => void emitAck(s, 'ticket.join', { ticketId: t.id }).then(resolve));
    });
    expect(ack).toMatchObject({ ok: true });
    expect(ack.data!.viewers.map((v) => v.userId)).toEqual([w.agentA]);
  });

  it('a viewer that vanished without disconnecting falls out after the TTL', async () => {
    const t = await customerTicket(A);
    const a = track(await connect(A, { token: w.tokens.agentA }));
    await emitAck(a, 'ticket.join', { ticketId: t.id });
    // a stale entry, as left behind by a crashed api copy
    const { PresenceService } = await import('../src/realtime/presence.service');
    const presence = A.app.get(PresenceService);
    await presence.beat(t.id, 'ghost-socket', { userId: w.agentA2, name: 'ghost', typing: false });
    expect((await presence.list(t.id)).map((v) => v.userId)).toContain(w.agentA2);
    await sleep(3_200); // PRESENCE_TTL_MS=3000 in tests
    const ack = await emitAck<{ data: { viewers: { userId: number }[] } }>(a, 'presence.beat', { ticketId: t.id, typing: false });
    expect(ack.data.viewers.map((v) => v.userId)).toEqual([w.agentA]);
  });

  it('the customer page gets public events only, and catches up after reconnect by event id', async () => {
    const t = await customerTicket(A);
    await assignTo(t.id, w.agentA);
    const portal = track(await connect(B, { portalToken: t.token }));
    const got = collect<Record<string, unknown>>(portal, 'portal.event');
    await call(A, 'POST', `/tickets/${t.id}/messages`, { token: w.tokens.agentA, body: { kind: 'note', body: 'секрет', lastSeenMessageId: null } });
    await call(A, 'POST', `/tickets/${t.id}/status`, { token: w.tokens.agentA, body: { status: 'waiting_customer' } });
    await until(() => got.length > 0);
    await sleep(150);
    expect(got.map((e) => e.type)).toEqual(['status_changed']);
    expect(Object.keys(got[0]!).sort()).toEqual(['createdAt', 'id', 'ticketId', 'type']);

    portal.disconnect();
    await inTx(db, (ctx) => addAgentMessage(ctx, { ticketId: t.id, kind: 'note', body: 'ще секрет', lastSeenMessageId: null, confirm: true }, { kind: 'agent', userId: w.agentA }));
    await call(A, 'POST', `/tickets/${t.id}/status`, { token: w.tokens.agentA, body: { status: 'open' } });
    const again = track(await connect(A, { portalToken: t.token }));
    const sync = await emitAck<{ ok: boolean; data: { items: { id: number; type: string }[] } }>(again, 'sync', { after: (got[0] as { id: number }).id });
    expect(sync.data.items.map((e) => e.type)).toEqual(['status_changed']);
    expect(sync.data.items[0]!.id).toBeGreaterThan((got[0] as { id: number }).id);
  });

  it('staff catch up over REST after reconnect: events after the last id, in order', async () => {
    const t = await customerTicket(A);
    const all = await call<{ items: { id: number; type: string }[] }>(A, 'GET', `/tickets/${t.id}/events?after=0`, { token: w.tokens.agentA });
    expect(all.body.items[0]!.type).toBe('ticket_created');
    await call(A, 'POST', `/tickets/${t.id}/priority`, { token: w.tokens.agentA, body: { priority: 'urgent' } });
    const tail = await call<{ items: { type: string }[] }>(B, 'GET', `/tickets/${t.id}/events?after=${all.body.items.at(-1)!.id}`, { token: w.tokens.leadA });
    expect(tail.body.items.map((e) => e.type)).toEqual(['priority_changed']);
  });
});

describe('report', () => {
  it('the period is in calendar days of each team’s own time zone', async () => {
    const w = await world();
    await db.team.update({ where: { id: w.teamB }, data: { timezone: 'Europe/Warsaw' } });
    const kyiv = await customerTicket(A, 'kyiv@customer.test');
    const warsaw = await customerTicket(A, 'warsaw@customer.test');
    // 10 Jan 00:30 in Kyiv (still 9 Jan in UTC) → inside; 11 Jan 00:30 in Warsaw (10 Jan in UTC) → outside
    await db.$executeRaw`UPDATE tickets SET created_at = '2027-01-09T22:30:00Z' WHERE id = ${kyiv.id}`;
    await db.$executeRaw`UPDATE tickets SET created_at = '2027-01-10T23:30:00Z', team_id = ${w.teamB} WHERE id = ${warsaw.id}`;
    const res = await call<{ total: { tickets: number }; byTeam: { teamId: number; tickets: number }[] }>(A, 'GET', '/reports?from=2027-01-10&to=2027-01-10', {
      token: w.tokens.admin,
    });
    expect(res.status).toBe(200);
    expect(res.body.total.tickets).toBe(1);
    expect(res.body.byTeam).toEqual([expect.objectContaining({ teamId: w.teamA, tickets: 1 })]);
  });
});
