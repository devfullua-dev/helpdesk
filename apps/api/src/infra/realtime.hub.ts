import { Injectable, Logger } from '@nestjs/common';
import { rooms } from '@helpdesk/core';
import type { Server } from 'socket.io';

interface SocketUser {
  role: string;
  teamIds: number[];
}

/** Holds the Socket.IO server once the gateway is up; emits through the Redis adapter to all copies. */
@Injectable()
export class RealtimeHub {
  private readonly log = new Logger('hub');
  private server: Server | null = null;

  attach(server: Server): void {
    this.server = server;
  }

  emit(rooms: string[], event: string, payload: unknown): void {
    if (!this.server || rooms.length === 0) return;
    this.server.to(rooms).emit(event, payload);
    const e = payload as { type?: string; ticketId?: number; data?: { to?: number } };
    if (event === 'ticket.event' && e.type === 'team_changed' && e.ticketId && typeof e.data?.to === 'number') {
      void this.evict(e.ticketId, e.data.to);
    }
  }

  /**
   * A ticket moved to another team: staff who had it open but cannot see the new team leave its
   * room (on every api copy — fetchSockets goes through the adapter), so they get no further events.
   */
  private async evict(ticketId: number, teamId: number): Promise<void> {
    try {
      const sockets = await this.server!.in(rooms.ticket(ticketId)).fetchSockets();
      for (const s of sockets) {
        const user = (s.data as { user?: SocketUser }).user;
        if (!user || (user.role !== 'admin' && !user.teamIds.includes(teamId))) {
          s.leave(rooms.ticket(ticketId));
          s.emit('ticket.revoked', { ticketId });
        }
      }
    } catch (err) {
      this.log.warn(`evict failed: ${(err as Error).message}`);
    }
  }
}
