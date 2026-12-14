import { Actor, TicketStatus } from './enums';

/**
 * Ticket status transitions: who may move a ticket from one status to another.
 * `staff` = agent, lead and admin; `lead+` = lead and admin; `system` = worker / inbound mail.
 * The README table is rendered from this list, so behaviour and documentation cannot drift apart.
 */
export type TransitionActor = 'staff' | 'lead+' | 'customer' | 'system';

export interface Transition {
  from: TicketStatus;
  to: TicketStatus;
  by: TransitionActor[];
  why: string;
}

export const TRANSITIONS: readonly Transition[] = [
  { from: 'new', to: 'open', by: ['staff', 'system'], why: 'agent takes it into work / first public reply' },
  { from: 'new', to: 'waiting_customer', by: ['staff'], why: 'reply "and wait for the customer"' },
  { from: 'new', to: 'on_hold', by: ['staff'], why: 'waiting on a third party / internal' },
  { from: 'new', to: 'resolved', by: ['staff'], why: 'solved' },
  { from: 'open', to: 'waiting_customer', by: ['staff'], why: 'question to the customer' },
  { from: 'open', to: 'on_hold', by: ['staff'], why: 'waiting on a third party / internal' },
  { from: 'open', to: 'resolved', by: ['staff'], why: 'solved' },
  { from: 'waiting_customer', to: 'open', by: ['staff', 'customer', 'system'], why: 'customer replied (pause ends)' },
  { from: 'waiting_customer', to: 'on_hold', by: ['staff'], why: 'internal wait' },
  { from: 'waiting_customer', to: 'resolved', by: ['staff'], why: 'solved' },
  { from: 'on_hold', to: 'open', by: ['staff', 'customer', 'system'], why: 'back to work / customer replied' },
  { from: 'on_hold', to: 'waiting_customer', by: ['staff'], why: 'question to the customer' },
  { from: 'on_hold', to: 'resolved', by: ['staff'], why: 'solved' },
  { from: 'resolved', to: 'open', by: ['staff', 'customer', 'system'], why: 'customer replied / reopened' },
  { from: 'resolved', to: 'closed', by: ['staff', 'system'], why: '3 days without a customer reply (auto) or manual' },
  // spam, test messages, duplicates: closed by a lead without resolution; merge closes the duplicate
  { from: 'new', to: 'closed', by: ['lead+', 'system'], why: 'spam (lead) / merged into another ticket' },
  { from: 'open', to: 'closed', by: ['lead+', 'system'], why: 'spam (lead) / merged into another ticket' },
  { from: 'waiting_customer', to: 'closed', by: ['lead+', 'system'], why: 'spam (lead) / merged into another ticket' },
  { from: 'on_hold', to: 'closed', by: ['lead+', 'system'], why: 'spam (lead) / merged into another ticket' },
  // closed is final: a customer reply to a closed ticket opens a new ticket linked to the old one
];

function matches(by: TransitionActor, actor: Actor): boolean {
  switch (by) {
    case 'staff':
      return actor === 'agent' || actor === 'lead' || actor === 'admin';
    case 'lead+':
      return actor === 'lead' || actor === 'admin';
    default:
      return by === actor;
  }
}

export function canTransition(from: TicketStatus, to: TicketStatus, actor: Actor): boolean {
  return TRANSITIONS.some((t) => t.from === from && t.to === to && t.by.some((b) => matches(b, actor)));
}

/** Statuses the actor may pick from the current one (for the status menu in the UI). */
export function allowedTargets(from: TicketStatus, actor: Actor): TicketStatus[] {
  return TRANSITIONS.filter((t) => t.from === from && t.by.some((b) => matches(b, actor))).map((t) => t.to);
}
