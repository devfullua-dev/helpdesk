'use client';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Suspense } from 'react';
import { api, ApiError, errorText, unwrap, type Schemas } from '@/api/client';
import { Alert, Card, Field, Input, Select, Spinner } from '@/components/ui';
import { qk, useAgents, useTeams } from '@/lib/queries';
import { useUrlState } from '@/lib/url';

type Stat = Schemas['Report']['total'];

const iso = (d: Date) => d.toISOString().slice(0, 10);
const minutes = (m: number | null) => {
  if (m === null) return '—';
  if (m < 60) return `${Math.round(m)} хв`;
  if (m < 60 * 48) return `${(m / 60).toFixed(1)} год`;
  return `${(m / 1440).toFixed(1)} д`;
};
const pct = (x: number | null) => (x === null ? '—' : `${Math.round(x * 1000) / 10}%`);

function Row({ name, s }: { name: string; s: Stat }) {
  return (
    <tr className="border-b border-stone-100 last:border-0">
      <td className="px-3 py-2">{name}</td>
      <td className="px-3 py-2 text-right font-mono tabular">{s.tickets}</td>
      <td className="px-3 py-2 text-right font-mono tabular">{minutes(s.firstResponseMedianMin)}</td>
      <td className="px-3 py-2 text-right font-mono tabular">{minutes(s.firstResponseP90Min)}</td>
      <td className="px-3 py-2 text-right font-mono tabular">{minutes(s.resolutionMedianMin)}</td>
      <td className="px-3 py-2 text-right font-mono tabular">{minutes(s.resolutionP90Min)}</td>
      <td className="px-3 py-2 text-right font-mono tabular">{pct(s.slaMetShare)}</td>
      <td className="px-3 py-2 text-right font-mono tabular">
        {s.ratingAvg ?? '—'} <span className="text-xs text-stone-400">({s.ratings})</span>
      </td>
    </tr>
  );
}

function Table({ title, rows }: { title: string; rows: { key: string | number; name: string; s: Stat }[] }) {
  return (
    <Card title={title}>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="border-b border-stone-200 text-[11px] uppercase tracking-wide text-stone-500">
            <tr>
              <th className="px-3 py-2 text-left font-semibold" />
              <th className="px-3 py-2 text-right font-semibold">Тікетів</th>
              <th className="px-3 py-2 text-right font-semibold">1-а відп., медіана</th>
              <th className="px-3 py-2 text-right font-semibold">1-а відп., p90</th>
              <th className="px-3 py-2 text-right font-semibold">Рішення, медіана</th>
              <th className="px-3 py-2 text-right font-semibold">Рішення, p90</th>
              <th className="px-3 py-2 text-right font-semibold">У межах SLA</th>
              <th className="px-3 py-2 text-right font-semibold">Оцінка</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <Row key={r.key} name={r.name} s={r.s} />
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function ReportView() {
  const { params, set } = useUrlState();
  const { data: teams } = useTeams();
  const { data: agents } = useAgents();
  const today = new Date();
  const from = params.get('from') ?? iso(new Date(today.getTime() - 89 * 86_400_000));
  const to = params.get('to') ?? iso(today);
  const teamId = params.get('teamId') ? Number(params.get('teamId')) : undefined;
  const agentId = params.get('agentId') ? Number(params.get('agentId')) : undefined;
  const query = { from, to, teamId, agentId };

  const q = useQuery({
    queryKey: qk.report(query),
    queryFn: async () => {
      const started = performance.now();
      const r = await unwrap(api.GET('/api/reports', { params: { query } }));
      return { ...r, clientMs: Math.round(performance.now() - started) };
    },
    placeholderData: keepPreviousData,
  });
  const fieldErrors = q.error instanceof ApiError ? q.error.fieldErrors() : {};

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <h1 className="mr-4 self-center text-lg font-semibold">Звіт</h1>
        <Field label="З" htmlFor="from" error={fieldErrors.from}>
          <Input id="from" type="date" value={from} onChange={(e) => set({ from: e.target.value })} />
        </Field>
        <Field label="По" htmlFor="to" error={fieldErrors.to}>
          <Input id="to" type="date" value={to} onChange={(e) => set({ to: e.target.value })} />
        </Field>
        <Field label="Команда" htmlFor="team">
          <Select id="team" className="w-52" value={teamId ?? ''} onChange={(e) => set({ teamId: e.target.value || null })}>
            <option value="">Усі</option>
            {(teams ?? []).map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Агент" htmlFor="agent">
          <Select id="agent" className="w-52" value={agentId ?? ''} onChange={(e) => set({ agentId: e.target.value || null })}>
            <option value="">Усі</option>
            {(agents ?? [])
              .filter((a) => !teamId || a.teamIds.includes(teamId))
              .map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
          </Select>
        </Field>
        <div className="flex items-center gap-2 self-center text-xs text-stone-500">
          {q.isFetching && <Spinner />}
          {q.data && <span className="tabular">сервер {q.data.tookMs} мс · разом {q.data.clientMs} мс</span>}
        </div>
      </div>
      {q.error && !Object.keys(fieldErrors).length && <Alert>{errorText(q.error)}</Alert>}
      <p className="text-xs text-stone-500">
        Тікети, створені в період (дати UTC). Час — календарний від створення до першої відповіді / рішення. «У межах SLA» — частка тікетів, у яких обидва строки вкладено.
      </p>
      {q.data && (
        <>
          <Table title="Разом" rows={[{ key: 'total', name: 'Усі тікети', s: q.data.total }]} />
          <Table title="За командами" rows={q.data.byTeam.map((t) => ({ key: t.teamId, name: t.name, s: t }))} />
          <Table title="За агентами" rows={q.data.byAgent.map((a) => ({ key: a.agentId, name: a.name, s: a }))} />
        </>
      )}
    </div>
  );
}

export default function ReportsPage() {
  return (
    <Suspense>
      <ReportView />
    </Suspense>
  );
}
