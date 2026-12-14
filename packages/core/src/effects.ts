/**
 * Side effects collected inside a transaction and executed only after it commits:
 * socket events, BullMQ jobs, notifications. If the process dies before running them, the
 * database still has everything (events table, timestamps, outbox) and the sweeper or a
 * reconnecting client catches up — effects are an accelerator, never the source of truth.
 */
export interface EventRecord {
  id: number;
  ticketId: number;
  teamId: number;
  type: string;
  actorUserId: number | null;
  actorKind: string;
  public: boolean;
  data: Record<string, unknown>;
  createdAt: Date;
}

export interface NotificationRecord {
  id: number;
  userId: number;
  ticketId: number | null;
  type: string;
  data: Record<string, unknown>;
  createdAt: Date;
}

export interface Effects {
  events: EventRecord[];
  notifications: NotificationRecord[];
  /** teams whose queue may now be assignable (new ticket, freed slot, shift start) */
  assignTeams: Set<number>;
  /** replies to release when the undo window closes */
  replyReleases: { messageId: number; at: Date }[];
  /** outbox rows ready to send */
  outbound: number[];
  /** next SLA instant per ticket */
  slaTimers: { ticketId: number; at: Date }[];
  /** resolved tickets: auto-close instant */
  autocloses: { ticketId: number; at: Date }[];
  /** users whose queue/load changed (dashboard refresh) */
  users: Set<number>;
}

export function newEffects(): Effects {
  return {
    events: [],
    notifications: [],
    assignTeams: new Set(),
    replyReleases: [],
    outbound: [],
    slaTimers: [],
    autocloses: [],
    users: new Set(),
  };
}

export function mergeEffects(into: Effects, from: Effects): Effects {
  into.events.push(...from.events);
  into.notifications.push(...from.notifications);
  from.assignTeams.forEach((t) => into.assignTeams.add(t));
  into.replyReleases.push(...from.replyReleases);
  into.outbound.push(...from.outbound);
  into.slaTimers.push(...from.slaTimers);
  into.autocloses.push(...from.autocloses);
  from.users.forEach((u) => into.users.add(u));
  return into;
}
