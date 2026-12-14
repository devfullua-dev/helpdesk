/** Domain enumerations shared by every layer. Values are stored as-is in Postgres enums. */

export const PRIORITIES = ['urgent', 'high', 'normal', 'low'] as const;
export type Priority = (typeof PRIORITIES)[number];

export const TICKET_STATUSES = ['new', 'open', 'waiting_customer', 'on_hold', 'resolved', 'closed'] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

/** Statuses that occupy a slot of the agent's concurrent-ticket limit. */
export const ACTIVE_STATUSES: readonly TicketStatus[] = ['new', 'open', 'waiting_customer', 'on_hold'];

export function isActiveStatus(status: TicketStatus): boolean {
  return ACTIVE_STATUSES.includes(status);
}

export const STAFF_ROLES = ['agent', 'lead', 'admin'] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

/** Who performs an action: staff roles, the customer, or the system itself (worker, inbound mail). */
export type Actor = StaffRole | 'customer' | 'system';

export const LANGUAGES = ['uk', 'en', 'pl', 'ru'] as const;
export type Language = (typeof LANGUAGES)[number];

export const MESSAGE_KINDS = ['customer', 'reply', 'note', 'system'] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

export const CHANNELS = ['email', 'web'] as const;
export type Channel = (typeof CHANNELS)[number];
