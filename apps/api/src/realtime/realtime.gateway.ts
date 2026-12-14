import { Logger } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { AppError, publicPayload, resolveAccessToken, rooms } from '@helpdesk/core';
import type { Server, Socket } from 'socket.io';
import { z } from 'zod';
import { AccessService } from '../auth/access.service';
import { sessionTokenFrom } from '../auth/auth.guard';
import { AuthService } from '../auth/auth.service';
import type { StaffUser } from '../auth/auth.types';
import { mapError } from '../http/error.filter';
import { PrismaService } from '../infra/prisma.service';
import { RealtimeHub } from '../infra/realtime.hub';
import { TicketsQuery } from '../tickets/tickets.query';
import { PresenceService } from './presence.service';

interface SocketData {
  user?: StaffUser;
  portalTicketId?: number;
  tickets: Set<number>;
  typing: Map<number, boolean>;
  /** Settles when the handshake is authenticated (or rejected). Socket.IO delivers messages
   *  without waiting for the async connection hook, so every handler awaits this first. */
  ready: Promise<void>;
}

const TicketMsg = z.object({ ticketId: z.number().int().positive() });
const BeatMsg = TicketMsg.extend({ typing: z.boolean().default(false) });
const SyncMsg = z.object({ ticketId: z.number().int().positive().optional(), teamId: z.number().int().positive().optional(), after: z.number().int().min(0) });

type Ack<T> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } };

/**
 * Socket.IO endpoint (`/socket.io`, through nginx to either api copy; the Redis adapter relays
 * room broadcasts between copies).
 *
 * Who receives what is decided here, at join time:
 *   staff    → user:{id}, staff, team:{id} for each of their teams (admins: admin); ticket:{id} only
 *              after `ticket.join` passes the same access check as GET /tickets/:id;
 *   customer → portal:{ticketId} of the magic link only, which carries public events without data.
 * Missed events are fetched with `sync` (or GET …/events?after=), by event id.
 */
@WebSocketGateway({ path: '/socket.io', cors: false, pingInterval: 10_000, pingTimeout: 5_000 })
export class RealtimeGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect {
  private readonly log = new Logger('realtime');
  @WebSocketServer() server!: Server;

  constructor(
    private readonly hub: RealtimeHub,
    private readonly auth: AuthService,
    private readonly access: AccessService,
    private readonly presence: PresenceService,
    private readonly prisma: PrismaService,
    private readonly query: TicketsQuery,
  ) {}

  afterInit(server: Server): void {
    this.hub.attach(server);
  }

  private data(socket: Socket): SocketData {
    return socket.data as SocketData;
  }

  async handleConnection(socket: Socket): Promise<void> {
    const data = this.data(socket);
    data.tickets = new Set();
    data.typing = new Map();
    data.ready = this.authenticate(socket, data);
    await data.ready;
  }

  private async authenticate(socket: Socket, data: SocketData): Promise<void> {
    try {
      const portalToken = typeof socket.handshake.auth?.portalToken === 'string' ? socket.handshake.auth.portalToken : undefined;
      if (portalToken) {
        const { ticketId } = await resolveAccessToken(this.prisma.client, portalToken);
        data.portalTicketId = ticketId;
        await socket.join(rooms.portal(ticketId));
        socket.emit('ready', { kind: 'customer', ticketId });
        return;
      }
      const bearer = typeof socket.handshake.auth?.token === 'string' ? socket.handshake.auth.token : undefined;
      const user = await this.auth.resolve(bearer ?? sessionTokenFrom({ headers: socket.handshake.headers }));
      if (!user) throw new AppError('UNAUTHENTICATED', 401, 'Потрібно увійти');
      data.user = user;
      const join = [rooms.user(user.id), rooms.staff, ...user.teamIds.map(rooms.team)];
      if (user.role === 'admin') join.push(rooms.admin);
      await socket.join(join);
      socket.emit('ready', { kind: 'staff', userId: user.id, teamIds: user.teamIds });
    } catch (err) {
      const e = mapError(err);
      socket.emit('error.auth', { code: e.code, message: e.message });
      socket.disconnect(true);
    }
  }

  async handleDisconnect(socket: Socket): Promise<void> {
    const data = this.data(socket);
    for (const ticketId of data.tickets ?? []) {
      await this.presence.leave(ticketId, socket.id).catch(() => undefined);
      await this.broadcastPresence(ticketId);
    }
  }

  private staff(socket: Socket): StaffUser {
    const user = this.data(socket).user;
    if (!user) throw new AppError('FORBIDDEN', 403, 'Лише для співробітників');
    return user;
  }

  private async run<T>(socket: Socket, fn: () => Promise<T>): Promise<Ack<T>> {
    try {
      await this.data(socket).ready;
      return { ok: true, data: await fn() };
    } catch (err) {
      const e = mapError(err);
      if (e.status >= 500) this.log.error((err as Error)?.stack ?? String(err));
      return { ok: false, error: { code: e.code, message: e.message } };
    }
  }

  private async broadcastPresence(ticketId: number): Promise<void> {
    try {
      this.server.to(rooms.ticket(ticketId)).emit('presence', { ticketId, viewers: await this.presence.list(ticketId) });
    } catch {
      // presence is best-effort
    }
  }

  @SubscribeMessage('ticket.join')
  join(@ConnectedSocket() socket: Socket, @MessageBody() body: unknown) {
    return this.run(socket, async () => {
      const user = this.staff(socket);
      const { ticketId } = TicketMsg.parse(body);
      await this.access.ticket(user, ticketId); // same check as the REST endpoint
      await socket.join(rooms.ticket(ticketId));
      this.data(socket).tickets.add(ticketId);
      await this.presence.beat(ticketId, socket.id, { userId: user.id, name: user.name, typing: false });
      await this.broadcastPresence(ticketId);
      return { viewers: await this.presence.list(ticketId) };
    });
  }

  @SubscribeMessage('ticket.leave')
  leave(@ConnectedSocket() socket: Socket, @MessageBody() body: unknown) {
    return this.run(socket, async () => {
      const { ticketId } = TicketMsg.parse(body);
      await socket.leave(rooms.ticket(ticketId));
      this.data(socket).tickets.delete(ticketId);
      await this.presence.leave(ticketId, socket.id);
      await this.broadcastPresence(ticketId);
      return {};
    });
  }

  /** Heartbeat every few seconds while the ticket is open; carries the "typing a reply" flag. */
  @SubscribeMessage('presence.beat')
  beat(@ConnectedSocket() socket: Socket, @MessageBody() body: unknown) {
    return this.run(socket, async () => {
      const user = this.staff(socket);
      const { ticketId, typing } = BeatMsg.parse(body);
      const data = this.data(socket);
      if (!data.tickets.has(ticketId)) throw new AppError('FORBIDDEN', 403, 'Спершу відкрийте тікет');
      await this.presence.beat(ticketId, socket.id, { userId: user.id, name: user.name, typing });
      if (data.typing.get(ticketId) !== typing) {
        data.typing.set(ticketId, typing);
        await this.broadcastPresence(ticketId);
      }
      return { viewers: await this.presence.list(ticketId) };
    });
  }

  /** Catch-up after reconnect: events after the last id the client has, with the same access rules. */
  @SubscribeMessage('sync')
  sync(@ConnectedSocket() socket: Socket, @MessageBody() body: unknown) {
    return this.run(socket, async () => {
      const msg = SyncMsg.parse(body);
      const data = this.data(socket);
      if (data.portalTicketId) {
        const rows = await this.prisma.client.ticketEvent.findMany({
          where: { ticketId: data.portalTicketId, public: true, id: { gt: msg.after } },
          orderBy: { id: 'asc' },
          take: 500,
        });
        return { items: rows.map((e) => publicPayload({ ...e, data: {}, public: true })) };
      }
      const user = this.staff(socket);
      return this.query.events(user, { ticketId: msg.ticketId, teamId: msg.teamId, after: msg.after });
    });
  }
}
