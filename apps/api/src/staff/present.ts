import type { Team, User } from '@helpdesk/core';

export function presentTeam(t: Team) {
  return {
    id: t.id,
    name: t.name,
    timezone: t.timezone,
    weekly: t.weekly as { start: string; end: string }[][],
    holidays: t.holidays,
    dayLengthMinutes: t.dayLengthMinutes,
    defaultLanguage: t.defaultLanguage,
  };
}

export function presentAgent(u: User) {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role,
    teamIds: [] as number[],
    onShift: u.onShift,
    openCount: u.openCount,
    maxOpenTickets: u.maxOpenTickets,
    languages: u.languages,
    lastAssignedAt: u.lastAssignedAt?.toISOString() ?? null,
    disabled: u.disabledAt !== null,
  };
}
