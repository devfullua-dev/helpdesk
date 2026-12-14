import { Message, Ticket } from '@prisma/client';
import { Ctx } from './db';
import { AppError } from './errors';
import { addCustomerMessage, createTicket, CreateTicketInput } from './tickets/service';
import { lockTicket } from './tickets/core';

/** Web form "contact support". */
export async function createTicketFromForm(
  ctx: Ctx,
  input: Omit<CreateTicketInput, 'channel' | 'inboundEmailId'>,
): Promise<{ ticket: Ticket; message: Message }> {
  return createTicket(ctx, { ...input, channel: 'web' });
}

/**
 * Customer reply from the magic-link page. Same rules as a mail reply: reopens a resolved ticket;
 * a closed ticket cannot be answered here (the page offers a new request instead).
 */
export async function customerWebReply(ctx: Ctx, ticketId: number, body: string): Promise<{ ticket: Ticket; message: Message }> {
  const t = await lockTicket(ctx, ticketId);
  if (t.mergedIntoId) throw new AppError('TICKET_MERGED', 410, 'Звернення об’єднано з іншим');
  if (t.status === 'closed') throw new AppError('INVALID_TRANSITION', 409, 'Звернення закрите. Створіть нове.');
  return addCustomerMessage(ctx, t, { customerId: t.customerId, body, via: 'web' });
}
