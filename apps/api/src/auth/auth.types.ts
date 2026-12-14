import type { StaffRole } from '@helpdesk/shared';

export interface StaffUser {
  id: number;
  email: string;
  name: string;
  role: StaffRole;
  teamIds: number[];
  onShift: boolean;
}

export const SESSION_COOKIE = 'hd_session';
