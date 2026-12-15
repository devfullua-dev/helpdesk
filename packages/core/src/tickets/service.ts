import { Channel, Message, Priority, Ticket } from '@prisma/client';
import { formatTicketRef, isActiveStatus, stripTicketRefs } from '@helpdesk/shared';
import { createAccessToken, ticketLink } from '../access';
import { Ctx } from '../db';
import { AppError, notFound } from '../errors';
import { Actor, recordEvent } from '../events';
import { queueEmail } from '../mail/outbound';
import { detectLanguage, normalizeLanguage, route } from '../routing';
import { applyStatus, lockTicket, recomputeSla, slaTick } from './core';

export interface CustomerRef {
  email: string;
  name?: string | null;
}

/** Customer by e-mail, created on first contact. Safe under concurrency (ON CONFLICT). */
export async function upsertCustomer(ctx: Ctx, ref: CustomerRef, language: string | null): Promise<{ id: number; email: string }> {
  const email = ref.email.trim().toLowerCase();
  const [row] = await ctx.tx.$queryRaw<{ id: number; email: string }[]>`
    INSERT INTO customers (email, name, language, created_at) VALUES (${email}, ${ref.name ?? null}, ${language}, ${ctx.now})
    ON CONFLICT (email) DO UPDATE SET name = COALESCE(customers.name, EXCLUDED.name)
    RETURNING id, email`;
  return row!;
}

export interface CreateTicketInput {
  customer: CustomerRef;
  subject: string;
  body: string;
  language?: string | null;
  channel: Channel;
  toAddress?: string | null;
  parentTicketId?: number | null;
  inboundEmailId?: number | null;
}

/**
 * New ticket: customer, routing (team + priority), first message, SLA clocks, history, the
 * acknowledgement mail with the ticket number and a password-less link, and a nudge to assignment.
 */
export async function createTicket(ctx: Ctx, input: CreateTicketInput): Promise<{ ticket: Ticket; message: Message }> {
  const detected = normalizeLanguage(input.language) ?? detectLanguage(`${input.subject}\n${input.body}`);
  const customer = await upsertCustomer(ctx, input.customer, detected);
  const language = detected ?? 'uk';
  const r = await route(ctx.tx, { toAddress: input.toAddress ?? null, subject: input.subject, language });
  const subject = stripTicketRefs(input.subject).slice(0, 500) || '(без теми)';

  let ticket = await ctx.tx.ticket.create({
    data: {
      customerId: customer.id,
      teamId: r.teamId,
      priority: r.priority,
      status: 'new',
      language,
      subject,
      channel: input.channel,
      toAddress: input.toAddress ?? null,
      parentTicketId: input.parentTicketId ?? null,
      createdAt: ctx.now,
      updatedAt: ctx.now,
      queuedAt: ctx.now,
      lastCustomerMessageAt: ctx.now,
    },
  });
  const message = await ctx.tx.message.create({
    data: {
      ticketId: ticket.id,
      originalTicketId: ticket.id,
      kind: 'customer',
      authorCustomerId: customer.id,
      body: input.body,
      createdAt: ctx.now,
      inboundEmailId: input.inboundEmailId ?? null,
    },
  });
  ticket = await ctx.tx.ticket.update({ where: { id: ticket.id }, data: { lastPublicMessageId: message.id } });
  ticket = await recomputeSla(ctx, ticket);

  const actor: Actor = { kind: 'customer', userId: null };
  await recordEvent(
    ctx,
    ticket,
    'ticket_created',
    actor,
    { channel: input.channel, priority: ticket.priority, teamId: ticket.teamId, ruleId: r.ruleId, parentTicketId: ticket.parentTicketId },
    true,
  );
  await recordEvent(ctx, ticket, 'customer_message', actor, { messageId: message.id }, true);

  const raw = await createAccessToken(ctx, ticket.id);
  const ref = formatTicketRef(ticket.id);
  const parentNote = ticket.parentTicketId
    ? `Попереднє звернення ${formatTicketRef(ticket.parentTicketId)} закрите, тому ми відкрили нове.\n`
    : '';
  await queueEmail(ctx, {
    ticketId: ticket.id,
    kind: 'ack',
    to: customer.email,
    subject: subject,
    body:
      `Ми отримали ваше звернення. Номер: ${ref}.\n${parentNote}` +
      `Відповідайте на цей лист або відкрийте переписку без пароля: ${ticketLink(raw)}\n`,
  });

  ctx.effects.assignTeams.add(ticket.teamId);
  return { ticket, message };
}

/**
 * Customer writes into an existing (non-closed) ticket: the message, the pause ends, a resolved
 * ticket reopens. Ticket must be locked. Closed tickets are handled by the caller (follow-up ticket).
 */
export async function addCustomerMessage(
  ctx: Ctx,
  ticket: Ticket,
  input: { customerId: number; body: string; inboundEmailId?: number | null; via: Channel },
): Promise<{ ticket: Ticket; message: Message }> {
  if (ticket.status === 'closed') throw new AppError('INVALID_TRANSITION', 409, 'Звернення закрите');
  const message = await ctx.tx.message.create({
    data: {
      ticketId: ticket.id,
      originalTicketId: ticket.id,
      kind: 'customer',
      authorCustomerId: input.customerId,
      body: input.body,
      createdAt: ctx.now,
      inboundEmailId: input.inboundEmailId ?? null,
    },
  });
  let t = await ctx.tx.ticket.update({
    where: { id: ticket.id },
    data: { lastCustomerMessageAt: ctx.now, lastPublicMessageId: message.id, updatedAt: ctx.now, version: ticket.version + 1 },
  });
  const actor: Actor = { kind: 'customer', userId: null };
  await recordEvent(ctx, t, 'customer_message', actor, { messageId: message.id, via: input.via }, true);
  if (t.status === 'waiting_customer' || t.status === 'on_hold' || t.status === 'resolved') {
    t = await applyStatus(ctx, t, 'open', actor, { reason: t.status === 'resolved' ? 'reopened_by_customer' : 'customer_replied' });
  }
  if (t.assigneeId) ctx.effects.users.add(t.assigneeId);
  else if (isActiveStatus(t.status)) ctx.effects.assignTeams.add(t.teamId);
  return { ticket: t, message };
}

export async function changePriority(ctx: Ctx, ticketId: number, priority: Priority, actor: Actor): Promise<Ticket> {
  let t = await lockTicket(ctx, ticketId);
  if (t.priority === priority) return t;
  if (t.mergedIntoId || t.status === 'closed') throw new AppError('INVALID_TRANSITION', 409, 'Закритий тікет не змінюється');
  const from = t.priority;
  t = await ctx.tx.ticket.update({ where: { id: t.id }, data: { priority, updatedAt: ctx.now, version: t.version + 1 } });
  await recordEvent(ctx, t, 'priority_changed', actor, { from, to: priority });
  // the deadline is recomputed from the creation time by the new rules
  t = await recomputeSla(ctx, t, true);
  return slaTick(ctx, t);
}

/**
 * Moves a ticket to another team: SLA recomputed by the new team's calendar; the assignee keeps it
 * only if they are a member of the new team, otherwise it goes to that team's queue.
 */
export async function changeTeam(ctx: Ctx, ticketId: number, teamId: number, actor: Actor): Promise<Ticket> {
  let t = await lockTicket(ctx, ticketId);
  if (t.teamId === teamId) return t;
  if (t.mergedIntoId || t.status === 'closed') throw new AppError('INVALID_TRANSITION', 409, 'Закритий тікет не змінюється');
  const team = await ctx.tx.team.findUnique({ where: { id: teamId } });
  if (!team) throw notFound('Команду');
  const fromTeam = t.teamId;
  const previousAssignee = t.assigneeId;
  let assigneeId = t.assigneeId;
  if (assigneeId) {
    const member = await ctx.tx.teamMember.findUnique({ where: { teamId_userId: { teamId, userId: assigneeId } } });
    if (!member) assigneeId = null;
  }
  t = await ctx.tx.ticket.update({
    where: { id: t.id },
    data: {
      teamId,
      assigneeId,
      queuedAt: assigneeId ? t.queuedAt : ctx.now,
      assignedAt: assigneeId ? t.assignedAt : null,
      updatedAt: ctx.now,
      version: t.version + 1,
    },
  });
  // history row for both teams' viewers: one in the old team, one in the new
  const change = { from: fromTeam, to: teamId, previousAssigneeId: previousAssignee, keptAssignee: assigneeId !== null };
  await recordEvent(ctx, { id: t.id, teamId: fromTeam }, 'team_changed', actor, change);
  await recordEvent(ctx, t, 'team_changed', actor, change);
  if (previousAssignee) ctx.effects.users.add(previousAssignee);
  t = await recomputeSla(ctx, t, true);
  t = await slaTick(ctx, t);
  ctx.effects.assignTeams.add(teamId);
  ctx.effects.assignTeams.add(fromTeam);
  return t;
}
