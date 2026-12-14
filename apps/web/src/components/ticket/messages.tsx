'use client';
import type { MessageView } from '@/api/client';
import { Button, cx } from '@/components/ui';
import { formatDuration, fmtFull, useServerNow } from '@/lib/time';

function UndoCountdown({ m, onCancel, busy }: { m: MessageView; onCancel: () => void; busy: boolean }) {
  const now = useServerNow(250);
  const left = m.sendAt ? new Date(m.sendAt).getTime() - now : 0;
  if (left <= 0) return <span className="text-xs text-stone-500">надсилається…</span>;
  return (
    <span className="flex items-center gap-2 text-xs text-teal-900">
      відправка через <span className="font-mono tabular">{formatDuration(left)}</span>
      <Button size="sm" variant="danger" onClick={onCancel} disabled={busy} data-testid={`cancel-${m.id}`}>
        Скасувати
      </Button>
    </span>
  );
}

function Attachments({ m, hrefFor }: { m: MessageView; hrefFor: (id: number) => string }) {
  if (m.attachments.length === 0) return null;
  return (
    <ul className="mt-2 flex flex-wrap gap-2">
      {m.attachments.map((a) => (
        <li key={a.id}>
          <a href={hrefFor(a.id)} className="inline-flex items-center gap-1 rounded border border-stone-300 bg-white px-2 py-0.5 text-xs text-stone-700 hover:border-teal-600">
            📎 {a.filename} <span className="text-stone-400">{Math.ceil(a.size / 1024)} КБ</span>
          </a>
        </li>
      ))}
    </ul>
  );
}

/**
 * Conversation. Customer messages on the left; replies on the right; internal notes look different
 * on purpose (amber, dashed, labelled) so nobody mistakes them for something the customer sees.
 */
export function Conversation({
  messages,
  onCancel,
  cancelling,
  attachmentHref,
  staff = true,
}: {
  messages: MessageView[];
  onCancel?: (id: number) => void;
  cancelling?: number | null;
  attachmentHref: (id: number) => string;
  staff?: boolean;
}) {
  return (
    <ol className="space-y-3">
      {messages.map((m) => {
        const mine = m.kind === 'reply';
        const note = m.kind === 'note';
        return (
          <li key={m.id} id={`m${m.id}`} className={cx('flex', mine || note ? 'justify-end' : 'justify-start')}>
            <article
              data-kind={m.kind}
              className={cx(
                'max-w-[80%] rounded-lg px-4 py-3 text-sm',
                m.kind === 'customer' && 'border border-stone-200 bg-white',
                mine && m.deliveryStatus !== 'cancelled' && 'border border-teal-200 bg-teal-50',
                mine && m.deliveryStatus === 'cancelled' && 'border border-stone-200 bg-stone-50 text-stone-400 line-through',
                note && 'border-2 border-dashed border-amber-300 bg-amber-50',
                m.kind === 'system' && 'bg-stone-200/60 text-xs text-stone-600',
              )}
            >
              <header className="mb-1 flex flex-wrap items-center gap-x-2 text-xs text-stone-500">
                {note && <span className="rounded bg-amber-200 px-1.5 py-0.5 font-semibold uppercase tracking-wide text-amber-900">Внутрішня нотатка — клієнт не бачить</span>}
                <span className="font-medium text-stone-700">{m.author.name ?? (m.kind === 'customer' ? 'Клієнт' : staff ? 'Співробітник' : 'Служба підтримки')}</span>
                <time dateTime={m.createdAt}>{fmtFull(m.createdAt)}</time>
                {m.originalTicketId !== m.ticketId && <span className="text-stone-400">з HD-{String(m.originalTicketId).padStart(6, '0')}</span>}
                {mine && m.deliveryStatus === 'sent' && staff && <span className="text-teal-700">✓ надіслано</span>}
                {mine && m.deliveryStatus === 'cancelled' && <span className="no-underline">скасовано</span>}
              </header>
              <div className="whitespace-pre-wrap break-words leading-relaxed">{m.body}</div>
              <Attachments m={m} hrefFor={attachmentHref} />
              {mine && m.deliveryStatus === 'scheduled' && onCancel && (
                <footer className="mt-2 border-t border-teal-200 pt-2">
                  <UndoCountdown m={m} onCancel={() => onCancel(m.id)} busy={cancelling === m.id} />
                </footer>
              )}
            </article>
          </li>
        );
      })}
    </ol>
  );
}
