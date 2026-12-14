import { Injectable } from '@nestjs/common';
import { AppError, newToken, sha256, verifyPassword } from '@helpdesk/core';
import type { StaffRole } from '@helpdesk/shared';
import { PrismaService } from '../infra/prisma.service';
import type { StaffUser } from './auth.types';

const SESSION_TTL_MS = 12 * 3_600_000;

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

@Injectable()
export class AuthService {
  constructor(private readonly prisma: PrismaService) {}

  async login(email: string, password: string): Promise<{ token: string; user: StaffUser; expiresAt: Date }> {
    const user = await this.prisma.client.user.findUnique({ where: { email: email.toLowerCase() } });
    // same answer for unknown e-mail and wrong password
    if (!user || user.disabledAt || !(await verifyPassword(password, user.passwordHash))) {
      throw new AppError('UNAUTHENTICATED', 401, 'Невірний email або пароль');
    }
    const token = newToken();
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    await this.prisma.client.session.create({ data: { tokenHash: token.hash, userId: user.id, expiresAt } });
    return { token: token.raw, user: (await this.userById(user.id))!, expiresAt };
  }

  async logout(raw: string): Promise<void> {
    await this.prisma.client.session.deleteMany({ where: { tokenHash: sha256(raw) } });
  }

  /** Staff user behind a session token, with team ids; null if unknown/expired/disabled. */
  async resolve(raw: string | undefined): Promise<StaffUser | null> {
    if (!raw || raw.length > 200) return null;
    const rows = await this.prisma.client.$queryRaw<{ user_id: number }[]>`
      SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ${sha256(raw)} AND s.expires_at > now() AND u.disabled_at IS NULL`;
    return rows[0] ? this.userById(rows[0].user_id) : null;
  }

  async userById(id: number): Promise<StaffUser | null> {
    const u = await this.prisma.client.user.findUnique({ where: { id }, include: { teams: true } });
    if (!u || u.disabledAt) return null;
    return { id: u.id, email: u.email, name: u.name, role: u.role as StaffRole, teamIds: u.teams.map((t) => t.teamId), onShift: u.onShift };
  }
}
