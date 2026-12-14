'use client';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Suspense, useRef, useState } from 'react';
import { api, errorText, unwrap, type Schemas } from '@/api/client';
import { TicketTable } from '@/components/ticket-table';
import { Alert, Card, cx, Kbd, Select, Spinner } from '@/components/ui';
import { asStatus, STATUS_LABEL } from '@/lib/labels';
import { qk, useMe, useTeams } from '@/lib/queries';
import { useSocketEvent } from '@/lib/socket';
import { syncServerNow } from '@/lib/time';
import { useUrlState } from '@/lib/url';

type Scope = 'mine' | 'team' | 'unassigned';
const SCOPES: { id: Scope; label: string }[] = [
  { id: 'mine', label: 'Мої' },
  { id: 'unassigned', label: 'Без агента' },
  { id: 'team', label: 'Уся команда' },
];

function QueueView() {
  const { params, set } = useUrlState();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const { data: teams } = useTeams();
  const [error, setError] = useState<string | null>(null);
  const scope = (params.get('scope') as Scope) || 'mine';
  const teamId = params.get('teamId') ? Number(params.get('teamId')) : undefined;
  const status = asStatus(params.get('status'));
  const query = { scope, teamId, status, limit: 100 } as const;

  const q = useQuery({
    queryKey: qk.queue(query),
    queryFn: async () => {
      const res = await unwrap(api.GET('/api/tickets/queue', { params: { query } }));
      syncServerNow(res.serverNow);
      return res;
    },
    placeholderData: keepPreviousData,
  });

  // live: any change in my teams refreshes the list (coalesced)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refresh = () => {
    if (timer.current) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      void qc.invalidateQueries({ queryKey: ['queue'] });
    }, 150);
  };
  useSocketEvent('ticket.event', refresh);
  useSocketEvent('agents.changed', refresh);

  const take = useMutation({
    mutationFn: (id: number) => unwrap(api.POST('/api/tickets/{id}/take', { params: { path: { id } } })),
    onSuccess: () => {
      setError(null);
      void qc.invalidateQueries({ queryKey: ['queue'] });
      void qc.invalidateQueries({ queryKey: qk.me });
    },
    onError: (err) => setError(errorText(err)),
  });

  const myTeams = (teams ?? []).filter((t) => me?.role === 'admin' || me?.teamIds.includes(t.id));
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-3">
        <h1 className="mr-4 text-lg font-semibold">Черга</h1>
        <div role="tablist" className="flex rounded-md bg-stone-200/70 p-0.5 text-sm">
          {SCOPES.map((s) => (
            <button
              key={s.id}
              role="tab"
              aria-selected={scope === s.id}
              onClick={() => set({ scope: s.id === 'mine' ? null : s.id })}
              className={cx('rounded px-3 py-1', scope === s.id ? 'bg-white font-medium shadow-sm' : 'text-stone-600 hover:text-stone-900')}
            >
              {s.label}
            </button>
          ))}
        </div>
        {scope !== 'mine' && (
          <Select aria-label="Команда" className="w-48" value={teamId ?? ''} onChange={(e) => set({ teamId: e.target.value || null })}>
            <option value="">Усі мої команди</option>
            {myTeams.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </Select>
        )}
        <Select aria-label="Статус" className="w-48" value={status ?? ''} onChange={(e) => set({ status: e.target.value || null })}>
          <option value="">Усі активні</option>
          {Object.entries(STATUS_LABEL).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </Select>
        <div className="ml-auto flex items-center gap-3 text-xs text-stone-500">
          {q.isFetching && <Spinner />}
          <span>
            <Kbd>j</Kbd>/<Kbd>k</Kbd> вибір · <Kbd>Enter</Kbd> відкрити · <Kbd>t</Kbd> взяти собі
          </span>
        </div>
      </div>
      {me && !me.onShift && scope === 'mine' && <Alert kind="info">Ви не на зміні — нові тікети вам не призначаються. Увімкніть «На зміні» вгорі.</Alert>}
      {error && <Alert>{error}</Alert>}
      {q.error && <Alert>{errorText(q.error)}</Alert>}
      <Card>
        {q.data ? (
          <TicketTable
            items={q.data.items as Schemas['TicketSummary'][]}
            onTake={scope !== 'mine' ? (id) => take.mutate(id) : undefined}
            emptyText={scope === 'mine' ? 'У вас немає активних тікетів' : 'Черга порожня'}
          />
        ) : (
          <div className="flex justify-center py-10">
            <Spinner />
          </div>
        )}
      </Card>
    </div>
  );
}

export default function QueuePage() {
  return (
    <Suspense>
      <QueueView />
    </Suspense>
  );
}
