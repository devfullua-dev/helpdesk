'use client';
import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';

export const qk = {
  me: ['me'] as const,
  teams: ['teams'] as const,
  agents: ['agents'] as const,
  notifications: ['notifications'] as const,
  queue: (params: Record<string, unknown>) => ['queue', params] as const,
  search: (params: Record<string, unknown>) => ['search', params] as const,
  ticket: (id: number) => ['ticket', id] as const,
  dashboard: (teamId?: number) => ['dashboard', teamId ?? null] as const,
  report: (params: Record<string, unknown>) => ['report', params] as const,
};

export function useMe() {
  return useQuery({ queryKey: qk.me, queryFn: () => unwrap(api.GET('/api/me')), staleTime: 30_000 });
}

export function useTeams() {
  return useQuery({ queryKey: qk.teams, queryFn: () => unwrap(api.GET('/api/teams')), staleTime: 60_000 });
}

export function useAgents() {
  return useQuery({ queryKey: qk.agents, queryFn: () => unwrap(api.GET('/api/agents')), staleTime: 15_000 });
}

export function useNotifications() {
  return useQuery({ queryKey: qk.notifications, queryFn: () => unwrap(api.GET('/api/notifications')) });
}
