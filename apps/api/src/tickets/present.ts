import { Prisma, Ticket } from '@helpdesk/core';
import { formatTicketRef } from '@helpdesk/shared';
import type { z } from 'zod';
import type { EventView, MessageView, TicketSummary } from '../http/dto';

export const summaryInclude = {
  assignee: { select: { id: true, name: true } },
  customer: { select: { id: true, email: true, name: true } },
} satisfies Prisma.TicketInclude;

type TicketWithRefs = Ticket & {
  assignee: { id: number; name: string } | null;
  customer: { id: number; email: string; name: string | null };
};

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export function presentTicket(t: TicketWithRefs): z.infer<typeof TicketSummary> {
  return {
    id: t.id,
    ref: formatTicketRef(t.id),
    subject: t.subject,
    status: t.status,
    priority: t.priority,
    language: t.language,
    channel: t.channel,
    teamId: t.teamId,
    assignee: t.assignee,
    customer: t.customer,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
    firstResponseAt: iso(t.firstResponseAt),
    slaNextDueAt: iso(t.slaNextDueAt),
    slaPausedAt: iso(t.slaPausedAt),
    firstResponse: { dueAt: iso(t.frDueAt), warnAt: iso(t.frWarnAt), warnedAt: iso(t.frWarnedAt), breachedAt: iso(t.frBreachedAt), met: t.frMet },
    resolution: {
      dueAt: t.slaPausedAt ? null : iso(t.resDueAt),
      warnAt: iso(t.resWarnAt),
      warnedAt: iso(t.resWarnedAt),
      breachedAt: iso(t.resBreachedAt),
      met: t.resMet,
    },
    mergedIntoId: t.mergedIntoId,
    parentTicketId: t.parentTicketId,
    version: t.version,
  };
}

export type MessageRow = Prisma.MessageGetPayload<{ include: { attachments: true } }>;

export function presentMessage(m: MessageRow, names: Map<number, string>, customerName: string | null): z.infer<typeof MessageView> {
  const type = m.kind === 'customer' ? 'customer' : m.kind === 'system' ? 'system' : 'staff';
  return {
    id: m.id,
    ticketId: m.ticketId,
    originalTicketId: m.originalTicketId,
    kind: m.kind,
    author: {
      type,
      id: type === 'customer' ? m.authorCustomerId : type === 'staff' ? m.authorUserId : null,
      name: type === 'customer' ? customerName : m.authorUserId ? (names.get(m.authorUserId) ?? null) : null,
    },
    body: m.body,
    createdAt: m.createdAt.toISOString(),
    deliveryStatus: m.deliveryStatus,
    sendAt: iso(m.sendAt),
    sentAt: iso(m.sentAt),
    attachments: m.attachments.map((a) => ({ id: a.id, filename: a.filename, contentType: a.contentType, size: a.size })),
  };
}

export type EventRow = Prisma.TicketEventGetPayload<object>;

export function presentEvent(e: EventRow, names: Map<number, string>): z.infer<typeof EventView> {
  return {
    id: e.id,
    ticketId: e.ticketId,
    teamId: e.teamId,
    type: e.type,
    actorUserId: e.actorUserId,
    actorName: e.actorUserId ? (names.get(e.actorUserId) ?? null) : null,
    actorKind: e.actorKind,
    data: (e.data ?? {}) as Record<string, unknown>,
    createdAt: e.createdAt.toISOString(),
  };
}
