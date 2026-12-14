import { Effects, EventRecord } from './effects';

/**
 * Socket.IO rooms and the events sent to them. Shared by the api (io.to(...).emit, spread to the
 * other copy by the Redis adapter) and the worker (Redis emitter) so both publish identically.
 *
 *   team:{id}          staff of the team: every ticket event of the team (history, queue, dashboard)
 *   ticket:{id}        staff who opened the ticket (presence/typing live here too)
 *   portal:{id}        the customer's page of the ticket: public events only, no internal data
 *   user:{id}          one staff member: notifications, own load
 *   admin              administrators: everything
 *   staff              every staff member: agent load / shift changes (lead dashboards)
 */
export const rooms = {
  team: (id: number) => `team:${id}`,
  ticket: (id: number) => `ticket:${id}`,
  portal: (id: number) => `portal:${id}`,
  user: (id: number) => `user:${id}`,
  admin: 'admin',
  staff: 'staff',
};

export interface Emission {
  rooms: string[];
  event: string;
  payload: unknown;
}

export interface TicketEventPayload {
  id: number;
  ticketId: number;
  teamId: number;
  type: string;
  actorUserId: number | null;
  actorKind: string;
  data: Record<string, unknown>;
  createdAt: string;
}

export function eventPayload(e: EventRecord): TicketEventPayload {
  return {
    id: e.id,
    ticketId: e.ticketId,
    teamId: e.teamId,
    type: e.type,
    actorUserId: e.actorUserId,
    actorKind: e.actorKind,
    data: e.data,
    createdAt: e.createdAt.toISOString(),
  };
}

/** What a customer may see of an event: type and time, never actor ids or internal data. */
export function publicPayload(e: EventRecord): { id: number; ticketId: number; type: string; createdAt: string } {
  return { id: e.id, ticketId: e.ticketId, type: e.type, createdAt: e.createdAt.toISOString() };
}

export function emissionsFromEffects(effects: Effects): Emission[] {
  const out: Emission[] = [];
  for (const e of effects.events) {
    out.push({ rooms: [rooms.team(e.teamId), rooms.ticket(e.ticketId), rooms.admin], event: 'ticket.event', payload: eventPayload(e) });
    if (e.public) out.push({ rooms: [rooms.portal(e.ticketId)], event: 'portal.event', payload: publicPayload(e) });
  }
  for (const n of effects.notifications) {
    out.push({
      rooms: [rooms.user(n.userId)],
      event: 'notification',
      payload: { id: n.id, type: n.type, ticketId: n.ticketId, data: n.data, createdAt: n.createdAt.toISOString() },
    });
  }
  if (effects.users.size > 0) out.push({ rooms: [rooms.staff], event: 'agents.changed', payload: { userIds: [...effects.users] } });
  return out;
}
