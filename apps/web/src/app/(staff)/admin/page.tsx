'use client';
import { AgentSchema, LANGUAGES, PRIORITIES, RoutingRuleSchema, TeamSchema } from '@helpdesk/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Suspense, useState, type FormEvent } from 'react';
import { api, errorText, unwrap, type AgentView, type Schemas, type TeamView } from '@/api/client';
import { Alert, Button, Card, cx, Field, Input, Select, Spinner, Textarea } from '@/components/ui';
import { errorAt, serverErrors, validate, type FieldErrors } from '@/lib/form';
import { LANG_LABEL, PRIORITY_LABEL, ROLE_LABEL } from '@/lib/labels';
import { qk, useTeams } from '@/lib/queries';
import { fmtFull } from '@/lib/time';
import { useUrlState } from '@/lib/url';

const DAYS = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Нд'];
type Rule = Schemas['RoutingRuleView'];

// ---------- teams

const rangesToText = (r: { start: string; end: string }[]) => r.map((x) => `${x.start}-${x.end}`).join(', ');
const textToRanges = (s: string) =>
  s
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const [start = '', end = ''] = p.split('-').map((x) => x.trim());
      return { start, end };
    });

function TeamForm({ team, onDone }: { team: TeamView | null; onDone: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(team?.name ?? '');
  const [lang, setLang] = useState(team?.defaultLanguage ?? 'uk');
  const [tz, setTz] = useState(team?.timezone ?? 'Europe/Kyiv');
  const [days, setDays] = useState<string[]>(team ? team.weekly.map(rangesToText) : ['09:00-18:00', '09:00-18:00', '09:00-18:00', '09:00-18:00', '09:00-18:00', '', '']);
  const [holidays, setHolidays] = useState((team?.holidays ?? []).join('\n'));
  const [dayLen, setDayLen] = useState(team?.dayLengthMinutes ? String(team.dayLengthMinutes) : '');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [message, setMessage] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: (body: ReturnType<typeof TeamSchema.parse>) =>
      team ? unwrap(api.PUT('/api/admin/teams/{id}', { params: { path: { id: team.id } }, body })) : unwrap(api.POST('/api/admin/teams', { body })),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.teams });
      onDone();
    },
    onError: (err) => {
      const s = serverErrors(err);
      setErrors(s.fields);
      setMessage(s.message);
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const value = {
      name,
      defaultLanguage: lang,
      calendar: {
        timezone: tz,
        weekly: days.map(textToRanges),
        holidays: holidays.split(/\s+/).filter(Boolean),
        ...(dayLen ? { dayLengthMinutes: Number(dayLen) } : {}),
      },
    };
    const v = validate(TeamSchema, value);
    if (!v.ok) return setErrors(v.errors);
    setErrors({});
    save.mutate(v.data);
  };

  return (
    <form onSubmit={submit} noValidate className="space-y-3 p-4">
      {message && <Alert>{message}</Alert>}
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Назва" htmlFor="t-name" error={errors.name}>
          <Input id="t-name" value={name} onChange={(e) => setName(e.target.value)} aria-invalid={!!errors.name} />
        </Field>
        <Field label="Часовий пояс (IANA)" htmlFor="t-tz" error={errors['calendar.timezone']}>
          <Input id="t-tz" value={tz} onChange={(e) => setTz(e.target.value)} aria-invalid={!!errors['calendar.timezone']} placeholder="Europe/Warsaw" />
        </Field>
        <Field label="Мова за замовчуванням" htmlFor="t-lang" error={errors.defaultLanguage}>
          <Select id="t-lang" value={lang} onChange={(e) => setLang(e.target.value)}>
            {LANGUAGES.map((l) => (
              <option key={l} value={l}>
                {LANG_LABEL[l]}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      <fieldset>
        <legend className="mb-1 text-xs font-semibold uppercase tracking-wide text-stone-600">Робочі години (місцевий час, проміжки через кому)</legend>
        {errors['calendar.weekly'] && <p className="mb-1 text-xs text-red-700">{errors['calendar.weekly']}</p>}
        <div className="grid gap-2 sm:grid-cols-7">
          {DAYS.map((d, i) => {
            const err = errorAt(errors, `calendar.weekly.${i}`);
            return (
              <Field key={d} label={d} htmlFor={`t-day-${i}`} error={err}>
                <Input
                  id={`t-day-${i}`}
                  value={days[i]}
                  placeholder="вихідний"
                  aria-invalid={!!err}
                  onChange={(e) => setDays((all) => all.map((x, j) => (j === i ? e.target.value : x)))}
                />
              </Field>
            );
          })}
        </div>
      </fieldset>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Свята (РРРР-ММ-ДД, по одному в рядку)" htmlFor="t-hol" error={errorAt(errors, 'calendar.holidays')}>
          <Textarea id="t-hol" rows={4} value={holidays} onChange={(e) => setHolidays(e.target.value)} />
        </Field>
        <Field label="Тривалість «робочого дня» для SLA, хв" htmlFor="t-len" error={errors['calendar.dayLengthMinutes']} hint="Порожньо — найдовший робочий день тижня">
          <Input id="t-len" inputMode="numeric" value={dayLen} onChange={(e) => setDayLen(e.target.value)} />
        </Field>
      </div>
      <div className="flex gap-2">
        <Button type="submit" variant="primary" disabled={save.isPending}>
          {team ? 'Зберегти (строки SLA активних тікетів буде перераховано)' : 'Створити команду'}
        </Button>
        <Button type="button" onClick={onDone}>
          Скасувати
        </Button>
      </div>
    </form>
  );
}

function Teams() {
  const { data: teams } = useTeams();
  const [editing, setEditing] = useState<TeamView | 'new' | null>(null);
  return (
    <Card title="Команди" actions={<Button size="sm" onClick={() => setEditing('new')}>Нова команда</Button>}>
      {editing && <TeamForm key={editing === 'new' ? 'new' : editing.id} team={editing === 'new' ? null : editing} onDone={() => setEditing(null)} />}
      <table className="w-full text-sm">
        <tbody>
          {(teams ?? []).map((t) => (
            <tr key={t.id} className="border-t border-stone-100">
              <td className="px-4 py-2 font-medium">{t.name}</td>
              <td className="px-4 py-2 text-stone-600">{t.timezone}</td>
              <td className="px-4 py-2 text-xs text-stone-600">{t.weekly.map((d, i) => `${DAYS[i]} ${rangesToText(d) || '—'}`).join(' · ')}</td>
              <td className="px-4 py-2 text-xs text-stone-500">{t.holidays.length} свят</td>
              <td className="px-4 py-2 text-right">
                <Button size="sm" variant="ghost" onClick={() => setEditing(t)}>
                  Змінити
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

// ---------- agents

function AgentForm({ agent, onDone }: { agent: AgentView | null; onDone: () => void }) {
  const qc = useQueryClient();
  const { data: teams } = useTeams();
  const [v, setV] = useState({
    email: agent?.email ?? '',
    name: agent?.name ?? '',
    role: agent?.role ?? 'agent',
    password: '',
    teamIds: agent?.teamIds ?? [],
    maxOpenTickets: String(agent?.maxOpenTickets ?? 20),
    languages: agent?.languages ?? ['uk'],
  });
  const [errors, setErrors] = useState<FieldErrors>({});
  const [message, setMessage] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (body: ReturnType<typeof AgentSchema.parse>) =>
      agent ? unwrap(api.PUT('/api/admin/agents/{id}', { params: { path: { id: agent.id } }, body })) : unwrap(api.POST('/api/admin/agents', { body })),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin-agents'] });
      void qc.invalidateQueries({ queryKey: qk.agents });
      onDone();
    },
    onError: (err) => {
      const s = serverErrors(err);
      setErrors(s.fields);
      setMessage(s.message);
    },
  });
  const toggle = <T,>(list: T[], x: T) => (list.includes(x) ? list.filter((y) => y !== x) : [...list, x]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setMessage(null);
    const r = validate(AgentSchema, { ...v, password: v.password || undefined });
    if (!r.ok) return setErrors(r.errors);
    if (!agent && !v.password) return setErrors({ password: 'Для нового співробітника потрібен пароль' });
    setErrors({});
    save.mutate(r.data);
  };
  return (
    <form onSubmit={submit} noValidate className="space-y-3 border-b border-stone-200 bg-stone-50 p-4">
      {message && <Alert>{message}</Alert>}
      <div className="grid gap-3 sm:grid-cols-4">
        <Field label="Email" htmlFor="a-email" error={errors.email}>
          <Input id="a-email" type="email" value={v.email} aria-invalid={!!errors.email} onChange={(e) => setV({ ...v, email: e.target.value })} />
        </Field>
        <Field label="Ім’я" htmlFor="a-name" error={errors.name}>
          <Input id="a-name" value={v.name} aria-invalid={!!errors.name} onChange={(e) => setV({ ...v, name: e.target.value })} />
        </Field>
        <Field label="Роль" htmlFor="a-role" error={errors.role}>
          <Select id="a-role" value={v.role} onChange={(e) => setV({ ...v, role: e.target.value as AgentView['role'] })}>
            {Object.entries(ROLE_LABEL).map(([k, l]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={agent ? 'Новий пароль (необов’язково)' : 'Пароль'} htmlFor="a-pass" error={errors.password}>
          <Input id="a-pass" type="password" autoComplete="new-password" value={v.password} aria-invalid={!!errors.password} onChange={(e) => setV({ ...v, password: e.target.value })} />
        </Field>
        <Field label="Ліміт одночасних тікетів" htmlFor="a-max" error={errors.maxOpenTickets}>
          <Input id="a-max" inputMode="numeric" value={v.maxOpenTickets} aria-invalid={!!errors.maxOpenTickets} onChange={(e) => setV({ ...v, maxOpenTickets: e.target.value })} />
        </Field>
      </div>
      <fieldset>
        <legend className="text-xs font-semibold uppercase tracking-wide text-stone-600">Команди</legend>
        <div className="mt-1 flex flex-wrap gap-3 text-sm">
          {(teams ?? []).map((t) => (
            <label key={t.id} className="flex items-center gap-1.5">
              <input type="checkbox" checked={v.teamIds.includes(t.id)} onChange={() => setV({ ...v, teamIds: toggle(v.teamIds, t.id) })} />
              {t.name}
            </label>
          ))}
        </div>
        {errorAt(errors, 'teamIds') && <p className="text-xs text-red-700">{errorAt(errors, 'teamIds')}</p>}
      </fieldset>
      <fieldset>
        <legend className="text-xs font-semibold uppercase tracking-wide text-stone-600">Мови</legend>
        <div className="mt-1 flex flex-wrap gap-3 text-sm">
          {LANGUAGES.map((l) => (
            <label key={l} className="flex items-center gap-1.5">
              <input type="checkbox" checked={v.languages.includes(l)} onChange={() => setV({ ...v, languages: toggle(v.languages, l) })} />
              {LANG_LABEL[l]}
            </label>
          ))}
        </div>
        {errorAt(errors, 'languages') && <p className="text-xs text-red-700">{errorAt(errors, 'languages')}</p>}
      </fieldset>
      <div className="flex gap-2">
        <Button type="submit" variant="primary" disabled={save.isPending}>
          {agent ? 'Зберегти' : 'Додати співробітника'}
        </Button>
        <Button type="button" onClick={onDone}>
          Скасувати
        </Button>
      </div>
    </form>
  );
}

function Agents() {
  const qc = useQueryClient();
  const { data: teams } = useTeams();
  const q = useQuery({ queryKey: ['admin-agents'], queryFn: () => unwrap(api.GET('/api/admin/agents')) });
  const [editing, setEditing] = useState<AgentView | 'new' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const disable = useMutation({
    mutationFn: (id: number) => unwrap(api.POST('/api/admin/agents/{id}/disable', { params: { path: { id } } })),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['admin-agents'] }),
    onError: (err) => setError(errorText(err)),
  });
  const teamName = new Map((teams ?? []).map((t) => [t.id, t.name]));
  return (
    <Card title="Співробітники" actions={<Button size="sm" onClick={() => setEditing('new')}>Додати</Button>}>
      {error && (
        <div className="p-3">
          <Alert>{error}</Alert>
        </div>
      )}
      {editing && <AgentForm key={editing === 'new' ? 'new' : editing.id} agent={editing === 'new' ? null : editing} onDone={() => setEditing(null)} />}
      {q.isLoading && <Spinner />}
      <div className="max-h-[560px] overflow-y-auto">
        <table className="w-full text-sm">
          <tbody>
            {(q.data ?? []).map((a) => (
              <tr key={a.id} className={cx('border-t border-stone-100', a.disabled && 'text-stone-400')}>
                <td className="px-4 py-1.5">{a.name}</td>
                <td className="px-4 py-1.5 text-xs">{a.email}</td>
                <td className="px-4 py-1.5 text-xs">{ROLE_LABEL[a.role]}</td>
                <td className="px-4 py-1.5 text-xs">{a.teamIds.map((t) => teamName.get(t)).join(', ')}</td>
                <td className="px-4 py-1.5 text-xs">{a.languages.join(', ')}</td>
                <td className="px-4 py-1.5 font-mono text-xs tabular">
                  {a.openCount}/{a.maxOpenTickets}
                </td>
                <td className="px-4 py-1.5 text-right">
                  {!a.disabled && (
                    <>
                      <Button size="sm" variant="ghost" onClick={() => setEditing(a)}>
                        Змінити
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => confirm(`Вимкнути ${a.name}?`) && disable.mutate(a.id)}>
                        Вимкнути
                      </Button>
                    </>
                  )}
                  {a.disabled && <span className="text-xs">вимкнено</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

// ---------- routing

function RuleForm({ rule, onDone }: { rule: Rule | null; onDone: () => void }) {
  const qc = useQueryClient();
  const { data: teams } = useTeams();
  const [v, setV] = useState({
    name: rule?.name ?? '',
    position: String(rule?.position ?? 100),
    toAddress: rule?.toAddress ?? '',
    subjectKeywords: (rule?.subjectKeywords ?? []).join(', '),
    language: rule?.language ?? '',
    teamId: String(rule?.teamId ?? teams?.[0]?.id ?? ''),
    priority: rule?.priority ?? '',
    enabled: rule?.enabled ?? true,
  });
  const [errors, setErrors] = useState<FieldErrors>({});
  const [message, setMessage] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (body: ReturnType<typeof RoutingRuleSchema.parse>) =>
      rule ? unwrap(api.PUT('/api/admin/routing-rules/{id}', { params: { path: { id: rule.id } }, body })) : unwrap(api.POST('/api/admin/routing-rules', { body })),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['rules'] });
      onDone();
    },
    onError: (err) => {
      const s = serverErrors(err);
      setErrors(s.fields);
      setMessage(s.message);
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const r = validate(RoutingRuleSchema, {
      name: v.name,
      position: v.position,
      toAddress: v.toAddress || undefined,
      subjectKeywords: v.subjectKeywords.split(',').map((s) => s.trim()).filter(Boolean),
      language: v.language || undefined,
      teamId: v.teamId,
      priority: v.priority || undefined,
      enabled: v.enabled,
    });
    if (!r.ok) return setErrors(r.errors);
    setErrors({});
    save.mutate(r.data);
  };
  return (
    <form onSubmit={submit} noValidate className="space-y-3 border-b border-stone-200 bg-stone-50 p-4">
      {message && <Alert>{message}</Alert>}
      <div className="grid gap-3 sm:grid-cols-4">
        <Field label="Назва" htmlFor="r-name" error={errors.name}>
          <Input id="r-name" value={v.name} aria-invalid={!!errors.name} onChange={(e) => setV({ ...v, name: e.target.value })} />
        </Field>
        <Field label="Порядок" htmlFor="r-pos" error={errors.position} hint="Менше — перевіряється раніше">
          <Input id="r-pos" inputMode="numeric" value={v.position} onChange={(e) => setV({ ...v, position: e.target.value })} />
        </Field>
        <Field label="Адреса отримувача" htmlFor="r-to" error={errors.toAddress}>
          <Input id="r-to" type="email" placeholder="billing@support.local" value={v.toAddress} aria-invalid={!!errors.toAddress} onChange={(e) => setV({ ...v, toAddress: e.target.value })} />
        </Field>
        <Field label="Слова в темі (через кому)" htmlFor="r-kw" error={errorAt(errors, 'subjectKeywords')}>
          <Input id="r-kw" placeholder="рахунок, оплата" value={v.subjectKeywords} onChange={(e) => setV({ ...v, subjectKeywords: e.target.value })} />
        </Field>
        <Field label="Мова" htmlFor="r-lang" error={errors.language}>
          <Select id="r-lang" value={v.language} onChange={(e) => setV({ ...v, language: e.target.value })}>
            <option value="">будь-яка</option>
            {LANGUAGES.map((l) => (
              <option key={l} value={l}>
                {LANG_LABEL[l]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Команда" htmlFor="r-team" error={errors.teamId}>
          <Select id="r-team" value={v.teamId} onChange={(e) => setV({ ...v, teamId: e.target.value })}>
            {(teams ?? []).map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Пріоритет" htmlFor="r-prio" error={errors.priority}>
          <Select id="r-prio" value={v.priority} onChange={(e) => setV({ ...v, priority: e.target.value as typeof v.priority })}>
            <option value="">звичайний</option>
            {PRIORITIES.map((p) => (
              <option key={p} value={p}>
                {PRIORITY_LABEL[p]}
              </option>
            ))}
          </Select>
        </Field>
        <label className="flex items-center gap-2 self-end pb-2 text-sm">
          <input type="checkbox" checked={v.enabled} onChange={(e) => setV({ ...v, enabled: e.target.checked })} /> Увімкнено
        </label>
      </div>
      <div className="flex gap-2">
        <Button type="submit" variant="primary" disabled={save.isPending}>
          Зберегти
        </Button>
        <Button type="button" onClick={onDone}>
          Скасувати
        </Button>
      </div>
    </form>
  );
}

function Routing() {
  const qc = useQueryClient();
  const { data: teams } = useTeams();
  const q = useQuery({ queryKey: ['rules'], queryFn: () => unwrap(api.GET('/api/admin/routing-rules')) });
  const [editing, setEditing] = useState<Rule | 'new' | null>(null);
  const del = useMutation({
    mutationFn: (id: number) => unwrap(api.DELETE('/api/admin/routing-rules/{id}', { params: { path: { id } } })),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['rules'] }),
  });
  const teamName = new Map((teams ?? []).map((t) => [t.id, t.name]));
  return (
    <Card title="Маршрутизація (перше правило, що збіглося, визначає команду)" actions={<Button size="sm" onClick={() => setEditing('new')}>Нове правило</Button>}>
      {editing && <RuleForm key={editing === 'new' ? 'new' : editing.id} rule={editing === 'new' ? null : editing} onDone={() => setEditing(null)} />}
      <table className="w-full text-sm">
        <tbody>
          {(q.data ?? []).map((r) => (
            <tr key={r.id} className={cx('border-t border-stone-100', !r.enabled && 'text-stone-400')}>
              <td className="px-4 py-2 font-mono text-xs">{r.position}</td>
              <td className="px-4 py-2 font-medium">{r.name}</td>
              <td className="px-4 py-2 text-xs">
                {[r.toAddress && `адреса = ${r.toAddress}`, r.subjectKeywords.length && `тема ∋ ${r.subjectKeywords.join(' | ')}`, r.language && `мова = ${r.language}`].filter(Boolean).join(' і ')}
              </td>
              <td className="px-4 py-2 text-xs">→ {teamName.get(r.teamId)}</td>
              <td className="px-4 py-2 text-xs">{r.priority ? PRIORITY_LABEL[r.priority] : ''}</td>
              <td className="px-4 py-2 text-right">
                <Button size="sm" variant="ghost" onClick={() => setEditing(r)}>
                  Змінити
                </Button>
                <Button size="sm" variant="ghost" onClick={() => confirm(`Видалити правило «${r.name}»?`) && del.mutate(r.id)}>
                  Видалити
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

// ---------- failed jobs

function Failures() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['failures'], queryFn: () => unwrap(api.GET('/api/admin/job-failures')), refetchInterval: 15_000 });
  const retry = useMutation({
    mutationFn: (id: number) => unwrap(api.POST('/api/admin/job-failures/{id}/retry', { params: { path: { id } } })),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['failures'] }),
  });
  return (
    <Card title="Фонові задачі, що вичерпали спроби">
      {(q.data ?? []).length === 0 ? (
        <div className="px-4 py-8 text-center text-sm text-stone-500">Збоїв немає</div>
      ) : (
        <table className="w-full text-sm">
          <tbody>
            {(q.data ?? []).map((f) => (
              <tr key={f.id} className={cx('border-t border-stone-100 align-top', f.resolvedAt && 'text-stone-400')}>
                <td className="px-4 py-2 font-mono text-xs">
                  {f.queue}/{f.jobName}
                </td>
                <td className="px-4 py-2 font-mono text-xs">{f.jobKey}</td>
                <td className="max-w-lg px-4 py-2 text-xs">
                  <div className="line-clamp-3 whitespace-pre-wrap">{f.error}</div>
                </td>
                <td className="px-4 py-2 text-xs">{f.attempts} спроб</td>
                <td className="px-4 py-2 text-xs">{fmtFull(f.failedAt)}</td>
                <td className="px-4 py-2 text-right">
                  {f.resolvedAt ? (
                    <span className="text-xs">повторено {fmtFull(f.resolvedAt)}</span>
                  ) : (
                    <Button size="sm" onClick={() => retry.mutate(f.id)}>
                      Повторити
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

const TABS = [
  ['teams', 'Команди'],
  ['agents', 'Співробітники'],
  ['routing', 'Маршрутизація'],
  ['failures', 'Збої задач'],
] as const;

function AdminView() {
  const { params, set } = useUrlState();
  const tab = params.get('tab') ?? 'teams';
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-4">
        <h1 className="text-lg font-semibold">Адміністрування</h1>
        <div role="tablist" className="flex rounded-md bg-stone-200/70 p-0.5 text-sm">
          {TABS.map(([k, label]) => (
            <button key={k} role="tab" aria-selected={tab === k} onClick={() => set({ tab: k === 'teams' ? null : k })} className={cx('rounded px-3 py-1', tab === k ? 'bg-white font-medium shadow-sm' : 'text-stone-600')}>
              {label}
            </button>
          ))}
        </div>
      </div>
      {tab === 'teams' && <Teams />}
      {tab === 'agents' && <Agents />}
      {tab === 'routing' && <Routing />}
      {tab === 'failures' && <Failures />}
    </div>
  );
}

export default function AdminPage() {
  return (
    <Suspense>
      <AdminView />
    </Suspense>
  );
}
