'use client';
import type { EventView } from '@/api/client';
import { cx } from '@/components/ui';
import { EVENT_LABEL, PRIORITY_LABEL, STATUS_LABEL } from '@/lib/labels';
import { fmtFull } from '@/lib/time';

function describe(e: EventView, names: Map<number, string>, teams: Map<number, string>): string {
  const d = e.data as Record<string, unknown>;
  const name = (id: unknown) => (typeof id === 'number' ? (names.get(id) ?? `#${id}`) : '—');
  switch (e.type) {
    case 'status_changed':
      return `${STATUS_LABEL[String(d.from)] ?? d.from} → ${STATUS_LABEL[String(d.to)] ?? d.to}${d.reason ? ` (${String(d.reason)})` : ''}`;
    case 'priority_changed':
      return `${PRIORITY_LABEL[String(d.from)] ?? d.from} → ${PRIORITY_LABEL[String(d.to)] ?? d.to}`;
    case 'team_changed':
      return `${teams.get(Number(d.from)) ?? d.from} → ${teams.get(Number(d.to)) ?? d.to}`;
    case 'assigned':
      return `${name(d.to)}${d.by === 'auto' ? ' (автоматично)' : d.by === 'take' ? ' («Взяти собі»)' : d.by === 'transfer' ? ' (передача)' : ''}${d.from ? `, раніше ${name(d.from)}` : ''}`;
    case 'unassigned':
      return `${name(d.from)}${d.reason === 'shift_ended' ? ' — пішов зі зміни' : ''}`;
    case 'sla_warning':
    case 'sla_breached':
      return `${d.clock === 'first_response' ? 'перша відповідь' : 'рішення'}, строк ${fmtFull(String(d.dueAt))}${d.late ? ' · наздогнано після простою' : ''}`;
    case 'merged_into':
      return `→ HD-${String(d.targetId ?? d.into ?? '').padStart(6, '0')}`;
    case 'merged_from':
      return `← HD-${String(d.sourceId ?? d.from ?? '').padStart(6, '0')}`;
    default:
      return '';
  }
}

export function History({ events, names, teams }: { events: EventView[]; names: Map<number, string>; teams: Map<number, string> }) {
  return (
    <ol className="relative space-y-2 border-l border-stone-200 pl-4 text-sm">
      {events.map((e) => (
        <li key={e.id} className="relative">
          <span className={cx('absolute -left-[21px] top-1.5 size-2.5 rounded-full ring-2 ring-white', e.type === 'sla_breached' ? 'bg-red-500' : e.type === 'sla_warning' ? 'bg-amber-400' : 'bg-stone-300')} />
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="font-medium">{EVENT_LABEL[e.type] ?? e.type}</span>
            <span className="text-stone-600">{describe(e, names, teams)}</span>
          </div>
          <div className="text-xs text-stone-500">
            {fmtFull(e.createdAt)} · {e.actorName ?? (e.actorKind === 'customer' ? 'клієнт' : e.actorKind === 'system' ? 'система' : e.actorKind)}
          </div>
        </li>
      ))}
    </ol>
  );
}
