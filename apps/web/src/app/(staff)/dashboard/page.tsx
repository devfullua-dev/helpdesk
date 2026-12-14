'use client';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Suspense, useRef, useState } from 'react';
import { api, errorText, unwrap, type AgentView } from '@/api/client';
import { TicketTable } from '@/components/ticket-table';
import { Alert, Card, cx, Select, Spinner } from '@/components/ui';
import { qk, useTeams } from '@/lib/queries';
import { useSocketEvent } from '@/lib/socket';
import { syncServerNow } from '@/lib/time';
import { useUrlState } from '@/lib/url';

function LoadBar({ a }: { a: AgentView }) {
  const pct = Math.min(100, Math.round((a.openCount / Math.max(1, a.maxOpenTickets)) * 100));
  return (
    <div className="flex items-center gap-2">
      <div className="h-2 w-28 overflow-hidden rounded-full bg-stone-200">
        <div className={cx('h-full', pct >= 100 ? 'bg-red-500' : pct >= 80 ? 'bg-amber-500' : 'bg-teal-600')} style={{ width: `${pct}%` }} />
      </div>
      <span className="font-mono text-xs tabular text-stone-600">
        {a.openCount}/{a.maxOpenTickets}
      </span>
    </div>
  );
}

function DashboardView() {
  const { params, set } = useUrlState();
  const qc = useQueryClient();
  const { data: teams } = useTeams();
  const [error, setError] = useState<string | null>(null);
  const teamId = params.get('teamId') ? Number(params.get('teamId')) : undefined;

  const q = useQuery({
    queryKey: qk.dashboard(teamId),
    queryFn: async () => {
      const d = await unwrap(api.GET('/api/dashboard', { params: { query: { teamId } } }));
      syncServerNow(d.serverNow);
      return d;
    },
    placeholderData: keepPreviousData,
  });

  // live: new tickets, assignments, status changes, SLA events, shift changes
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refresh = () => {
    if (timer.current) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      void qc.invalidateQueries({ queryKey: ['dashboard'] });
    }, 200);
  };
  useSocketEvent('ticket.event', refresh);
  useSocketEvent('agents.changed', refresh);

  const assign = useMutation({
    mutationFn: ({ ticketId, agentId }: { ticketId: number; agentId: number }) =>
      unwrap(api.POST('/api/tickets/{id}/transfer', { params: { path: { id: ticketId } }, body: { agentId } })),
    onSuccess: () => {
      setError(null);
      refresh();
    },
    onError: (err) => setError(errorText(err)),
  });

  const d = q.data;
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <h1 className="text-lg font-semibold">Панель керівника</h1>
        <Select aria-label="Команда" className="w-56" value={teamId ?? ''} onChange={(e) => set({ teamId: e.target.value || null })}>
          <option value="">Усі мої команди</option>
          {(teams ?? []).map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </Select>
        {q.isFetching && <Spinner />}
      </div>
      {error && <Alert>{error}</Alert>}
      {q.error && <Alert>{errorText(q.error)}</Alert>}
      {d && (
        <>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {d.teams.map((t) => (
              <div key={t.id} className="rounded-lg border border-stone-200 bg-white p-4" data-testid={`team-${t.id}`}>
                <div className="text-sm font-semibold">{t.name}</div>
                <dl className="mt-2 grid grid-cols-4 gap-2 text-center">
                  {[
                    ['Активні', t.active, 'text-stone-800'],
                    ['Без агента', t.unassigned, 'text-sky-700'],
                    ['Під загрозою', t.atRisk, 'text-amber-700'],
                    ['Прострочені', t.breached, 'text-red-700'],
                  ].map(([label, n, tone]) => (
                    <div key={String(label)}>
                      <dd className={cx('font-mono text-xl font-semibold tabular', String(tone))}>{n}</dd>
                      <dt className="text-[10px] uppercase tracking-wide text-stone-500">{label}</dt>
                    </div>
                  ))}
                </dl>
              </div>
            ))}
          </div>

          <div className="grid gap-4 xl:grid-cols-[420px_minmax(0,1fr)]">
            <Card title={`Агенти (${d.agents.filter((a) => a.onShift).length} на зміні)`}>
              <table className="w-full text-sm">
                <tbody>
                  {d.agents
                    .filter((a) => a.role !== 'admin')
                    .map((a) => (
                      <tr key={a.id} className="border-b border-stone-100 last:border-0">
                        <td className="px-3 py-1.5">
                          <span className={cx('mr-2 inline-block size-2 rounded-full', a.onShift ? 'bg-emerald-500' : 'bg-stone-300')} title={a.onShift ? 'на зміні' : 'не на зміні'} />
                          {a.name}
                        </td>
                        <td className="px-3 py-1.5 text-xs text-stone-500">{a.languages.join(', ')}</td>
                        <td className="px-3 py-1.5">
                          <LoadBar a={a} />
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </Card>
            <div className="space-y-4">
              <Card title={`Прострочені (${d.breached.length})`}>
                <TicketTable items={d.breached} emptyText="Прострочених немає" />
              </Card>
              <Card title={`Під загрозою прострочення (${d.atRisk.length})`}>
                <TicketTable items={d.atRisk} emptyText="Немає тікетів під загрозою" />
              </Card>
              <Card title={`Черга без агента (${d.unassigned.length})`}>
                {d.unassigned.length === 0 ? (
                  <div className="px-4 py-8 text-center text-sm text-stone-500">Черга порожня</div>
                ) : (
                  <ul className="divide-y divide-stone-100 text-sm">
                    {d.unassigned.map((t) => (
                      <li key={t.id} className="flex items-center gap-3 px-3 py-2">
                        <a href={`/tickets/${t.id}`} className="font-mono text-xs text-stone-500 hover:text-teal-700">
                          {t.ref}
                        </a>
                        <span className="min-w-0 flex-1 truncate">{t.subject}</span>
                        <Select
                          aria-label={`Призначити ${t.ref}`}
                          className="w-56 py-1 text-xs"
                          value=""
                          onChange={(e) => e.target.value && assign.mutate({ ticketId: t.id, agentId: Number(e.target.value) })}
                        >
                          <option value="">Призначити вручну…</option>
                          {d.agents
                            .filter((a) => a.teamIds.includes(t.teamId) && a.role !== 'admin')
                            .map((a) => (
                              <option key={a.id} value={a.id} disabled={a.openCount >= a.maxOpenTickets}>
                                {a.name} — {a.openCount}/{a.maxOpenTickets}
                              </option>
                            ))}
                        </Select>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

export default function DashboardPage() {
  return (
    <Suspense>
      <DashboardView />
    </Suspense>
  );
}
