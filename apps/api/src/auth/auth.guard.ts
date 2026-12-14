import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppError } from '@helpdesk/core';
import type { StaffRole } from '@helpdesk/shared';
import type { Request } from 'express';
import { AuthService, parseCookies } from './auth.service';
import { SESSION_COOKIE, StaffUser } from './auth.types';
import { PUBLIC_KEY, ROLES_KEY } from './decorators';

export function sessionTokenFrom(req: Pick<Request, 'headers'>): string | undefined {
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) return auth.slice(7).trim();
  return parseCookies(req.headers.cookie)[SESSION_COOKIE];
}

/** Global guard: every route needs a staff session unless marked @Public(); @Roles narrows it. */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly auth: AuthService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const targets = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, targets)) return true;
    const req = ctx.switchToHttp().getRequest<Request & { user?: StaffUser }>();
    const user = await this.auth.resolve(sessionTokenFrom(req));
    if (!user) throw new AppError('UNAUTHENTICATED', 401, 'Потрібно увійти');
    req.user = user;
    const roles = this.reflector.getAllAndOverride<StaffRole[] | undefined>(ROLES_KEY, targets);
    if (roles && !roles.includes(user.role)) throw new AppError('FORBIDDEN', 403, 'Недостатньо прав');
    return true;
  }
}
