import { Injectable } from '@nestjs/common';
import { AppError, Ticket } from '@helpdesk/core';
import { PrismaService } from '../infra/prisma.service';
import type { StaffUser } from './auth.types';

/**
 * Who sees what (checked in every endpoint and socket subscription):
 *   admin — everything; lead — the teams they belong to (and manage); agent — tickets of their teams.
 * Customers never reach these paths: they use magic links scoped to one ticket.
 */
@Injectable()
export class AccessService {
  constructor(private readonly prisma: PrismaService) {}

  canSeeTeam(user: StaffUser, teamId: number): boolean {
    return user.role === 'admin' || user.teamIds.includes(teamId);
  }

  /** Teams the user may filter by / see; `undefined` = all (admin). */
  visibleTeams(user: StaffUser): number[] | undefined {
    return user.role === 'admin' ? undefined : user.teamIds;
  }

  async ticket(user: StaffUser, id: number): Promise<Ticket> {
    const t = await this.prisma.client.ticket.findUnique({ where: { id } });
    if (!t) throw new AppError('NOT_FOUND', 404, 'Тікет не знайдено');
    if (!this.canSeeTeam(user, t.teamId)) throw new AppError('FORBIDDEN', 403, 'Тікет іншої команди');
    return t;
  }

  assertTeam(user: StaffUser, teamId: number): void {
    if (!this.canSeeTeam(user, teamId)) throw new AppError('FORBIDDEN', 403, 'Немає доступу до команди');
  }

  /** Leads manage only their teams; admins all. */
  assertManages(user: StaffUser, teamId: number): void {
    if (user.role === 'admin') return;
    if (user.role === 'lead' && user.teamIds.includes(teamId)) return;
    throw new AppError('FORBIDDEN', 403, 'Дія доступна керівнику команди');
  }
}
