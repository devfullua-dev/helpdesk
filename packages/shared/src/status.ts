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
  { from: 'new', to: 'open', by: ['staff', 'system'], why: 'агент узяв у роботу / перша відповідь клієнту' },
  { from: 'new', to: 'waiting_customer', by: ['staff'], why: 'відповідь «і чекаємо клієнта»' },
  { from: 'new', to: 'on_hold', by: ['staff'], why: 'чекаємо третю сторону / внутрішню відповідь' },
  { from: 'new', to: 'resolved', by: ['staff'], why: 'вирішено' },
  { from: 'open', to: 'waiting_customer', by: ['staff'], why: 'питання клієнту' },
  { from: 'open', to: 'on_hold', by: ['staff'], why: 'чекаємо третю сторону / внутрішню відповідь' },
  { from: 'open', to: 'resolved', by: ['staff'], why: 'вирішено' },
  { from: 'waiting_customer', to: 'open', by: ['staff', 'customer', 'system'], why: 'клієнт відповів (пауза SLA закінчується)' },
  { from: 'waiting_customer', to: 'on_hold', by: ['staff'], why: 'внутрішнє очікування' },
  { from: 'waiting_customer', to: 'resolved', by: ['staff'], why: 'вирішено' },
  { from: 'on_hold', to: 'open', by: ['staff', 'customer', 'system'], why: 'назад у роботу / клієнт відповів' },
  { from: 'on_hold', to: 'waiting_customer', by: ['staff'], why: 'питання клієнту' },
  { from: 'on_hold', to: 'resolved', by: ['staff'], why: 'вирішено' },
  { from: 'resolved', to: 'open', by: ['staff', 'customer', 'system'], why: 'клієнт відповів / перевідкрито' },
  { from: 'resolved', to: 'closed', by: ['staff', 'system'], why: '3 дні без відповіді клієнта (автоматично) або вручну' },
  // spam, test messages, duplicates: closed by a lead without resolution; merge closes the duplicate
  { from: 'new', to: 'closed', by: ['lead+', 'system'], why: 'спам (керівник) / об’єднано з іншим тікетом' },
  { from: 'open', to: 'closed', by: ['lead+', 'system'], why: 'спам (керівник) / об’єднано з іншим тікетом' },
  { from: 'waiting_customer', to: 'closed', by: ['lead+', 'system'], why: 'спам (керівник) / об’єднано з іншим тікетом' },
  { from: 'on_hold', to: 'closed', by: ['lead+', 'system'], why: 'спам (керівник) / об’єднано з іншим тікетом' },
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

const ACTOR_LABEL: Record<TransitionActor, string> = {
  staff: 'агент, керівник, адмін',
  'lead+': 'керівник, адмін',
  customer: 'клієнт',
  system: 'система',
};

/** Markdown table of TRANSITIONS for the README (a unit test keeps the README in sync). */
export function statusTableMarkdown(): string {
  const rows = TRANSITIONS.map((t) => `| \`${t.from}\` | \`${t.to}\` | ${t.by.map((b) => ACTOR_LABEL[b]).join('; ')} | ${t.why} |`);
  return ['| З | До | Хто | Коли |', '| --- | --- | --- | --- |', ...rows].join('\n');
}
