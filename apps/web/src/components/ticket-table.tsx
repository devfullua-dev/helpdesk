'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import type { TicketSummary } from '@/api/client';
import { cx, Empty, PriorityBadge, StatusBadge } from '@/components/ui';
import { formatDuration, fmt, useServerNow } from '@/lib/time';

/** Remaining time of the nearest pending SLA clock, by the server's clock. */
export function SlaCell({ t }: { t: TicketSummary }) {
  const now = useServerNow();
  const frPending = !t.firstResponseAt && t.firstResponse.dueAt;
  const due = frPending ? t.firstResponse.dueAt : t.resolution.dueAt;
  if (t.status === 'resolved' || t.status === 'closed') return <span className="text-xs text-stone-400">—</span>;
  if (t.slaPausedAt && !frPending) return <span className="text-xs text-violet-700">пауза</span>;
  if (!due) return <span className="text-xs text-stone-400">—</span>;
  const left = new Date(due).getTime() - now;
  const warnAt = frPending ? t.firstResponse.warnAt : t.resolution.warnAt;
  const warned = warnAt !== null && now >= new Date(warnAt).getTime();
  return (
    <span
      className={cx('font-mono text-xs tabular', left < 0 ? 'font-semibold text-red-700' : warned ? 'text-amber-700' : 'text-stone-700')}
      title={`${frPending ? 'Перша відповідь' : 'Рішення'} до ${fmt(due)}`}
    >
      {left < 0 ? `прострочено ${formatDuration(-left)}` : formatDuration(left)}
      <span className="ml-1 text-[10px] font-normal text-stone-400">{frPending ? '1-а' : 'ріш.'}</span>
    </span>
  );
}

/**
 * Ticket list with keyboard control: j/k or ↑/↓ move, Enter opens, `t` takes (when offered).
 * The selection survives live refreshes (kept by ticket id).
 */
export function TicketTable({ items, onTake, emptyText }: { items: TicketSummary[]; onTake?: (id: number) => void; emptyText: string }) {
  const router = useRouter();
  const [selected, setSelected] = useState<number | null>(null);
  const rows = useRef<Map<number, HTMLTableRowElement>>(new Map());
  const index = items.findIndex((t) => t.id === selected);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable || e.ctrlKey || e.metaKey || e.altKey) return;
      if (items.length === 0) return;
      const move = (d: number) => {
        const next = items[Math.min(items.length - 1, Math.max(0, (index < 0 ? -1 : index) + d))]!;
        setSelected(next.id);
        rows.current.get(next.id)?.focus();
        e.preventDefault();
      };
      if (e.key === 'j' || e.key === 'ArrowDown') move(1);
      else if (e.key === 'k' || e.key === 'ArrowUp') move(-1);
      else if (e.key === 'Enter' && index >= 0) router.push(`/tickets/${items[index]!.id}`);
      else if (e.key === 't' && index >= 0 && onTake && !items[index]!.assignee) onTake(items[index]!.id);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [items, index, onTake, router]);

  if (items.length === 0) return <Empty>{emptyText}</Empty>;
  return (
    <table className="w-full text-sm">
      <thead className="border-b border-stone-200 text-left text-[11px] uppercase tracking-wide text-stone-500">
        <tr>
          <th className="px-3 py-2 font-semibold">Номер</th>
          <th className="px-3 py-2 font-semibold">Тема / клієнт</th>
          <th className="px-3 py-2 font-semibold">Статус</th>
          <th className="px-3 py-2 font-semibold">Пріоритет</th>
          <th className="px-3 py-2 font-semibold">Агент</th>
          <th className="px-3 py-2 font-semibold">Залишилось (SLA)</th>
          <th className="px-3 py-2 font-semibold">Оновлено</th>
          {onTake && <th className="px-3 py-2" />}
        </tr>
      </thead>
      <tbody>
        {items.map((t) => (
          <tr
            key={t.id}
            ref={(el) => {
              if (el) rows.current.set(t.id, el);
              else rows.current.delete(t.id);
            }}
            tabIndex={0}
            data-ticket-id={t.id}
            onFocus={() => setSelected(t.id)}
            onClick={() => setSelected(t.id)}
            onDoubleClick={() => router.push(`/tickets/${t.id}`)}
            aria-selected={selected === t.id}
            className={cx('border-b border-stone-100 outline-none last:border-0', selected === t.id ? 'bg-teal-50 ring-1 ring-inset ring-teal-300' : 'hover:bg-stone-50')}
          >
            <td className="px-3 py-2 font-mono text-xs text-stone-500">
              <Link href={`/tickets/${t.id}`} className="hover:text-teal-700" tabIndex={-1}>
                {t.ref}
              </Link>
            </td>
            <td className="max-w-[420px] px-3 py-2">
              <Link href={`/tickets/${t.id}`} className="block truncate font-medium text-stone-900 hover:text-teal-700" tabIndex={-1}>
                {t.subject}
              </Link>
              <div className="truncate text-xs text-stone-500">{t.customer.name ? `${t.customer.name} · ${t.customer.email}` : t.customer.email}</div>
            </td>
            <td className="px-3 py-2">
              <StatusBadge status={t.status} />
            </td>
            <td className="px-3 py-2">
              <PriorityBadge priority={t.priority} />
            </td>
            <td className="px-3 py-2 text-xs text-stone-600">{t.assignee?.name ?? <span className="text-stone-400">у черзі</span>}</td>
            <td className="px-3 py-2">
              <SlaCell t={t} />
            </td>
            <td className="px-3 py-2 text-xs text-stone-500 tabular">{fmt(t.updatedAt)}</td>
            {onTake && (
              <td className="px-3 py-2 text-right">
                {!t.assignee && (
                  <button type="button" onClick={() => onTake(t.id)} className="rounded px-2 py-1 text-xs font-medium text-teal-700 hover:bg-teal-50">
                    Взяти собі
                  </button>
                )}
              </td>
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
