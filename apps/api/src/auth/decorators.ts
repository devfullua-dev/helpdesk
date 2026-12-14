import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import type { StaffRole } from '@helpdesk/shared';
import type { StaffUser } from './auth.types';

export const PUBLIC_KEY = 'public';
export const ROLES_KEY = 'roles';

/** No staff session needed (customer pages, inbound mail, login). */
export const Public = () => SetMetadata(PUBLIC_KEY, true);
/** Staff roles allowed on the route (default: any staff member). */
export const Roles = (...roles: StaffRole[]) => SetMetadata(ROLES_KEY, roles);

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext): StaffUser => {
  return ctx.switchToHttp().getRequest<{ user: StaffUser }>().user;
});
