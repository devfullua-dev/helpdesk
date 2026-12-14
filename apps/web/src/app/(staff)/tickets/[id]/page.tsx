'use client';
import { parseTicketQuery } from '@helpdesk/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { use, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, errorText, unwrap, type MessageView, type TicketDetail, type TicketSummary } from '@/api/client';
import { Editor, type Conflict, type Kind } from '@/components/ticket/editor';
import { History } from '@/components/ticket/history';
import { Conversation } from '@/components/ticket/messages';
import { Alert, Button, Card, cx, Input, PriorityBadge, Select, Spinner, StatusBadge } from '@/components/ui';
import { LANG_LABEL, PRIORITY_LABEL, STATUS_LABEL } from '@/lib/labels';
import { qk, useAgents, useMe, useTeams } from '@/lib/queries';
import { useOnConnect, useSocket, useSocketEvent } from '@/lib/socket';
import { formatDuration, fmtFull, syncServerNow, useServerNow } from '@/lib/time';

interface Viewer {
  userId: number;
  name: string;
  typing: boolean;
}

function Clock({ label, clock, stopped, paused }: { label: string; clock: TicketSummary['firstResponse']; stopped: string | null; paused?: boolean }) {
  const now = useServerNow();
  let text: string;
  let tone = 'text-stone-800';
  if (stopped) {
    text = clock.met === false ? 'не вкладено' : 'вкладено';
    tone = clock.met === false ? 'text-red-700' : 'text-emerald-700';
  } else if (paused) {
    text = 'на паузі (чекаємо клієнта)';
    tone = 'text-violet-700';
  } else if (!clock.dueAt) {
    text = '—';
  } else {
    const left = new Date(clock.dueAt).getTime() - now;
    text = left < 0 ? `прострочено на ${formatDuration(-left)}` : `залишилось ${formatDuration(left)}`;
    tone = left < 0 ? 'text-red-700 font-semibold' : clock.warnAt && now >= new Date(clock.warnAt).getTime() ? 'text-amber-700' : 'text-stone-800';
  }
  return (
    <div>
      <div className="text-[11px] uppercase tracking-wide text-stone-500">{label}</div>
      <div className={cx('font-mono text-sm tabular', tone)} data-testid={`sla-${label}`}>
        {text}
      </div>
      {clock.dueAt && !stopped && !paused && <div className="text-xs text-stone-500">до {fmtFull(clock.dueAt)}</div>}
    </div>
  );
}

function Presence({ viewers, meId }: { viewers: Viewer[]; meId: number }) {
  const others = viewers.filter((v) => v.userId !== meId);
  if (others.length === 0) return <span className="text-xs text-stone-400">Більше ніхто не переглядає</span>;
  return (
    <ul className="flex flex-wrap gap-2" aria-label="Хто зараз у тікеті" data-testid="presence">
      {others.map((v) => (
        <li key={v.userId} className={cx('flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs ring-1', v.typing ? 'bg-amber-50 text-amber-900 ring-amber-300' : 'bg-white text-stone-700 ring-stone-300')}>
          <span className={cx('size-1.5 rounded-full', v.typing ? 'animate-pulse bg-amber-500' : 'bg-emerald-500')} />
          {v.name} {v.typing ? 'пише відповідь…' : 'переглядає'}
        </li>
      ))}
    </ul>
  );
}

export default function TicketPage({ params }: { params: Promise<{ id: string }> }) {
  const id = Number(use(params).id);
  const qc = useQueryClient();
  const router = useRouter();
  const { data: me } = useMe();
  const { data: teams } = useTeams();
  const { data: agents } = useAgents();
  const { socket } = useSocket();
  const [tab, setTab] = useState<'conversation' | 'history'>('conversation');
  const [viewers, setViewers] = useState<Viewer[]>([]);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [revoked, setRevoked] = useState(false);
  const [mergeInput, setMergeInput] = useState('');
  const typingRef = useRef(false);
  /** Newest message on screen when the agent started this draft — what they actually read before writing. */
  const draftBase = useRef<number | null | undefined>(undefined);

  const q = useQuery({
    queryKey: qk.ticket(id),
    queryFn: async () => {
      const d = await unwrap(api.GET('/api/tickets/{id}', { params: { path: { id } } }));
      syncServerNow(d.serverNow);
      return d;
    },
    enabled: Number.isInteger(id) && id > 0,
  });
  const d = q.data as TicketDetail | undefined;
  const refresh = () => void qc.invalidateQueries({ queryKey: qk.ticket(id) });

  // live: join the ticket room (again after every reconnect), heartbeat with the typing flag
  useOnConnect((s) => {
    s.emit('ticket.join', { ticketId: id }, (ack: { ok: boolean; data?: { viewers: Viewer[] } }) => {
      if (ack?.ok && ack.data) setViewers(ack.data.viewers);
    });
  });
  useEffect(() => {
    if (!socket) return;
    const beat = setInterval(() => {
      socket.emit('presence.beat', { ticketId: id, typing: typingRef.current }, (ack: { ok: boolean; data?: { viewers: Viewer[] } }) => {
        if (ack?.ok && ack.data) setViewers(ack.data.viewers);
      });
    }, 8_000);
    return () => {
      clearInterval(beat);
      socket.emit('ticket.leave', { ticketId: id });
    };
  }, [socket, id]);
  useSocketEvent<{ ticketId: number; viewers: Viewer[] }>('presence', (p) => {
    if (p.ticketId === id) setViewers(p.viewers);
  });
  useSocketEvent<{ ticketId: number }>('ticket.event', (e) => {
    if (e.ticketId === id) refresh();
  });
  useSocketEvent<{ ticketId: number }>('ticket.revoked', (e) => {
    if (e.ticketId === id) setRevoked(true);
  });

  const setTyping = (typing: boolean) => {
    if (typingRef.current === typing) return;
    typingRef.current = typing;
    socket?.emit('presence.beat', { ticketId: id, typing });
  };

  /** Newest message the customer can see that is on screen — the base of the concurrent-reply check. */
  const lastSeen = useMemo(() => {
    const visible = (d?.messages ?? []).filter((m) => m.kind === 'customer' || (m.kind === 'reply' && m.deliveryStatus !== 'cancelled'));
    return visible.length ? visible[visible.length - 1]!.id : null;
  }, [d]);

  const post = async (kind: Kind, body: string, setStatus: string | undefined, confirm: boolean, lastSeenMessageId: number | null) => {
    setSendError(null);
    try {
      await unwrap(
        api.POST('/api/tickets/{id}/messages', {
          params: { path: { id } },
          body: { kind, body, lastSeenMessageId, confirm, setStatus: setStatus as TicketSummary['status'] | undefined },
        }),
      );
      setConflict(null);
      draftBase.current = undefined;
      refresh();
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.code === 'TICKET_HAS_NEW_MESSAGES') {
        setConflict({ messages: (err.details?.messages ?? []) as MessageView[], lastMessageId: Number(err.details?.lastMessageId) });
        refresh();
      } else setSendError(errorText(err));
      return false;
    }
  };

  const cancel = useMutation({
    mutationFn: (messageId: number) => unwrap(api.POST('/api/messages/{id}/cancel', { params: { path: { id: messageId } } })),
    onSettled: refresh,
    onError: (err) => setActionError(errorText(err)),
  });

  const action = useMutation({
    mutationFn: async (fn: () => Promise<unknown>) => fn(),
    onSuccess: () => {
      setActionError(null);
      refresh();
      void qc.invalidateQueries({ queryKey: ['queue'] });
    },
    onError: (err) => setActionError(errorText(err)),
  });

  if (q.isLoading) {
    return (
      <div className="flex justify-center py-16">
        <Spinner />
      </div>
    );
  }
  if (q.error || !d || !me) return <Alert>{q.error ? errorText(q.error) : 'Тікет не знайдено'}</Alert>;

  const t = d.ticket;
  const names = new Map((agents ?? []).map((a) => [a.id, a.name]));
  const teamNames = new Map((teams ?? []).map((x) => [x.id, x.name]));
  const active = ['new', 'open', 'waiting_customer', 'on_hold'].includes(t.status) && !t.mergedIntoId;
  const teammates = (agents ?? []).filter((a) => a.teamIds.includes(t.teamId) && a.id !== t.assignee?.id && !a.disabled);
  const canManage = me.role !== 'agent';
  const isOwner = t.assignee?.id === me.id;
  const editorBlocked = t.mergedIntoId ? 'Тікет об’єднано з іншим — відповідайте в основному.' : t.status === 'closed' ? 'Тікет закрито. Відповідь клієнта відкриє новий тікет.' : null;

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
      <div className="min-w-0 space-y-4">
        {revoked && <Alert kind="warn">Тікет перенесено в команду, до якої у вас немає доступу.</Alert>}
        <div>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <Link href="/queue" className="text-stone-500 hover:text-teal-700">
              ← Черга
            </Link>
            <span className="font-mono text-stone-500">{t.ref}</span>
            <StatusBadge status={t.status} />
            <PriorityBadge priority={t.priority} />
            {t.mergedIntoId && (
              <Link href={`/tickets/${t.mergedIntoId}`} className="text-teal-700 underline">
                об’єднано в HD-{String(t.mergedIntoId).padStart(6, '0')}
              </Link>
            )}
            {t.parentTicketId && (
              <Link href={`/tickets/${t.parentTicketId}`} className="text-teal-700 underline">
                продовження HD-{String(t.parentTicketId).padStart(6, '0')}
              </Link>
            )}
          </div>
          <h1 className="mt-1 text-xl font-semibold">{t.subject}</h1>
          <div className="mt-2">
            <Presence viewers={viewers} meId={me.id} />
          </div>
        </div>

        <div role="tablist" className="flex gap-1 border-b border-stone-200">
          {(
            [
              ['conversation', `Переписка (${d.messages.length})`],
              ['history', `Історія (${d.events.length})`],
            ] as const
          ).map(([k, label]) => (
            <button
              key={k}
              role="tab"
              aria-selected={tab === k}
              onClick={() => setTab(k)}
              className={cx('-mb-px border-b-2 px-3 py-2 text-sm', tab === k ? 'border-teal-700 font-medium text-teal-800' : 'border-transparent text-stone-500 hover:text-stone-800')}
            >
              {label}
            </button>
          ))}
        </div>

        {tab === 'conversation' ? (
          <Conversation messages={d.messages} onCancel={(mid) => cancel.mutate(mid)} cancelling={cancel.isPending ? (cancel.variables ?? null) : null} attachmentHref={(aid) => `/api/attachments/${aid}`} />
        ) : (
          <History events={d.events} names={names} teams={teamNames} />
        )}

        <Editor
          ticketId={id}
          disabled={editorBlocked}
          statuses={d.allowedStatuses.filter((s) => s !== 'closed')}
          onSend={(kind, body, setStatus) => post(kind, body, setStatus, false, draftBase.current === undefined ? lastSeen : draftBase.current)}
          onConfirmConflict={(kind, body, setStatus) => post(kind, body, setStatus, true, conflict?.lastMessageId ?? lastSeen)}
          onDismissConflict={() => setConflict(null)}
          onTyping={setTyping}
          onDraft={(hasText) => {
            if (!hasText) draftBase.current = undefined;
            else if (draftBase.current === undefined) draftBase.current = lastSeen;
          }}
          conflict={conflict}
          error={sendError}
        />
      </div>

      <aside className="space-y-4">
        {actionError && <Alert>{actionError}</Alert>}
        <Card title="SLA">
          <div className="grid gap-3 p-4">
            <Clock label="Перша відповідь" clock={t.firstResponse} stopped={t.firstResponseAt} />
            <Clock label="Рішення" clock={t.resolution} stopped={['resolved', 'closed'].includes(t.status) ? t.updatedAt : null} paused={!!t.slaPausedAt} />
          </div>
        </Card>

        <Card title="Тікет">
          <dl className="grid grid-cols-[110px_1fr] gap-x-3 gap-y-2 p-4 text-sm">
            <dt className="text-stone-500">Клієнт</dt>
            <dd className="break-all">
              {t.customer.name && <div>{t.customer.name}</div>}
              <Link className="text-teal-700 hover:underline" href={`/search?q=${encodeURIComponent(t.customer.email)}`}>
                {t.customer.email}
              </Link>
            </dd>
            <dt className="text-stone-500">Команда</dt>
            <dd>{d.team.name}</dd>
            <dt className="text-stone-500">Агент</dt>
            <dd>{t.assignee?.name ?? <span className="text-stone-400">у черзі команди</span>}</dd>
            <dt className="text-stone-500">Мова</dt>
            <dd>{LANG_LABEL[t.language] ?? t.language}</dd>
            <dt className="text-stone-500">Канал</dt>
            <dd>{t.channel === 'email' ? 'Email' : 'Форма на сайті'}</dd>
            <dt className="text-stone-500">Створено</dt>
            <dd>{fmtFull(t.createdAt)}</dd>
            {d.mergedChildren.length > 0 && (
              <>
                <dt className="text-stone-500">Дублі</dt>
                <dd className="space-x-2">
                  {d.mergedChildren.map((c) => (
                    <Link key={c.id} href={`/tickets/${c.id}`} className="font-mono text-xs text-teal-700 hover:underline">
                      {c.ref}
                    </Link>
                  ))}
                </dd>
              </>
            )}
          </dl>
        </Card>

        {active && (
          <Card title="Дії">
            <div className="space-y-3 p-4">
              {!t.assignee && (
                <Button variant="primary" className="w-full" onClick={() => action.mutate(() => unwrap(api.POST('/api/tickets/{id}/take', { params: { path: { id } } })))}>
                  Взяти собі
                </Button>
              )}
              <label className="block text-xs font-semibold uppercase tracking-wide text-stone-600">
                Статус
                <Select
                  className="mt-1"
                  value=""
                  onChange={(e) => {
                    const status = e.target.value as TicketSummary['status'];
                    if (status) action.mutate(() => unwrap(api.POST('/api/tickets/{id}/status', { params: { path: { id } }, body: { status } })));
                  }}
                >
                  <option value="">{STATUS_LABEL[t.status]} — змінити…</option>
                  {d.allowedStatuses.map((s) => (
                    <option key={s} value={s}>
                      {STATUS_LABEL[s]}
                    </option>
                  ))}
                </Select>
              </label>
              <label className="block text-xs font-semibold uppercase tracking-wide text-stone-600">
                Пріоритет
                <Select
                  className="mt-1"
                  value={t.priority}
                  onChange={(e) => {
                    const priority = e.target.value as TicketSummary['priority'];
                    action.mutate(() => unwrap(api.POST('/api/tickets/{id}/priority', { params: { path: { id } }, body: { priority } })));
                  }}
                >
                  {Object.entries(PRIORITY_LABEL).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </Select>
              </label>
              <label className="block text-xs font-semibold uppercase tracking-wide text-stone-600">
                Команда
                <Select
                  className="mt-1"
                  value={t.teamId}
                  onChange={(e) => {
                    const teamId = Number(e.target.value);
                    action.mutate(() => unwrap(api.POST('/api/tickets/{id}/team', { params: { path: { id } }, body: { teamId } })));
                  }}
                >
                  {(teams ?? []).map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.name}
                    </option>
                  ))}
                </Select>
              </label>
              {(canManage || isOwner || !t.assignee) && (
                <label className="block text-xs font-semibold uppercase tracking-wide text-stone-600">
                  {canManage ? 'Призначити' : 'Передати колезі'}
                  <Select
                    className="mt-1"
                    value=""
                    onChange={(e) => {
                      const agentId = Number(e.target.value);
                      if (agentId) action.mutate(() => unwrap(api.POST('/api/tickets/{id}/transfer', { params: { path: { id } }, body: { agentId } })));
                    }}
                  >
                    <option value="">Оберіть агента…</option>
                    {teammates.map((a) => (
                      <option key={a.id} value={a.id} disabled={a.openCount >= a.maxOpenTickets}>
                        {a.name} — {a.openCount}/{a.maxOpenTickets}
                        {a.onShift ? '' : ' (не на зміні)'}
                      </option>
                    ))}
                  </Select>
                </label>
              )}
              {t.assignee && (canManage || isOwner) && (
                <Button className="w-full" onClick={() => action.mutate(() => unwrap(api.POST('/api/tickets/{id}/unassign', { params: { path: { id } } })))}>
                  Повернути в чергу команди
                </Button>
              )}
              <form
                className="space-y-1"
                onSubmit={(e) => {
                  e.preventDefault();
                  const into = parseTicketQuery(mergeInput);
                  if (!into) return setActionError('Вкажіть номер основного тікета, наприклад HD-000123');
                  action.mutate(async () => {
                    await unwrap(api.POST('/api/tickets/{id}/merge', { params: { path: { id } }, body: { intoTicketId: into } }));
                    router.push(`/tickets/${into}`);
                  });
                }}
              >
                <label htmlFor="merge" className="block text-xs font-semibold uppercase tracking-wide text-stone-600">
                  Об’єднати як дубль у…
                </label>
                <div className="flex gap-2">
                  <Input id="merge" placeholder="HD-000123" value={mergeInput} onChange={(e) => setMergeInput(e.target.value)} />
                  <Button type="submit" disabled={!mergeInput.trim()}>
                    Об’єднати
                  </Button>
                </div>
              </form>
            </div>
          </Card>
        )}
      </aside>
    </div>
  );
}
