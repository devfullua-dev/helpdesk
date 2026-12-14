'use client';
import { useEffect, useRef, useState } from 'react';
import type { MessageView } from '@/api/client';
import { Alert, Button, cx, Kbd, Select, Textarea } from '@/components/ui';
import { STATUS_LABEL } from '@/lib/labels';
import { fmtFull } from '@/lib/time';

export type Kind = 'reply' | 'note';

const draftKey = (ticketId: number, kind: Kind) => `hd-draft:${ticketId}:${kind}`;

/** Draft per ticket and kind in localStorage: survives reloads and closed tabs, cleared on send. */
function useDraft(ticketId: number, kind: Kind): [string, (v: string) => void, () => void] {
  const [value, setValue] = useState('');
  useEffect(() => {
    setValue(localStorage.getItem(draftKey(ticketId, kind)) ?? '');
  }, [ticketId, kind]);
  const set = (v: string) => {
    setValue(v);
    if (v) localStorage.setItem(draftKey(ticketId, kind), v);
    else localStorage.removeItem(draftKey(ticketId, kind));
  };
  return [value, set, () => set('')];
}

export interface Conflict {
  messages: MessageView[];
  lastMessageId: number;
}

/**
 * Reply / internal note. The two modes look different (teal "to the customer" vs amber "internal")
 * so a note is never sent by mistake. Ctrl+Enter sends; the draft is saved as you type.
 */
export function Editor({
  ticketId,
  disabled,
  statuses,
  onSend,
  onTyping,
  onDraft,
  conflict,
  onConfirmConflict,
  onDismissConflict,
  error,
}: {
  ticketId: number;
  disabled?: string | null;
  statuses: string[];
  onSend: (kind: Kind, body: string, setStatus: string | undefined) => Promise<boolean>;
  onTyping: (typing: boolean) => void;
  /** Called on every change: whether the draft has text (starts / ends a draft). */
  onDraft?: (hasText: boolean) => void;
  conflict: Conflict | null;
  onConfirmConflict: (kind: Kind, body: string, setStatus: string | undefined) => Promise<boolean>;
  onDismissConflict: () => void;
  error?: string | null;
}) {
  const [kind, setKind] = useState<Kind>('reply');
  const [body, setBody, clear] = useDraft(ticketId, kind);
  const [setStatus, setSetStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);

  const typing = (v: string) => {
    setBody(v);
    onDraft?.(v.trim().length > 0);
    onTyping(v.length > 0);
    if (typingTimer.current) clearTimeout(typingTimer.current);
    typingTimer.current = setTimeout(() => onTyping(false), 4_000);
  };

  const send = async (confirmed = false) => {
    if (!body.trim() || busy) return;
    setBusy(true);
    const status = kind === 'reply' && setStatus ? setStatus : undefined;
    const ok = confirmed ? await onConfirmConflict(kind, body, status) : await onSend(kind, body, status);
    setBusy(false);
    if (ok) {
      clear();
      setSetStatus('');
      onTyping(false);
    }
  };

  useEffect(() => {
    // "r" focuses the reply box, "n" the note box (outside inputs)
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName) || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === 'r' || e.key === 'n') {
        setKind(e.key === 'r' ? 'reply' : 'note');
        setTimeout(() => area.current?.focus(), 0);
        e.preventDefault();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div className={cx('rounded-lg border-2 bg-white', kind === 'reply' ? 'border-teal-600' : 'border-dashed border-amber-400 bg-amber-50/60')}>
      <div role="tablist" className="flex items-center gap-1 border-b border-stone-200 px-2 pt-2">
        <button
          role="tab"
          aria-selected={kind === 'reply'}
          onClick={() => setKind('reply')}
          className={cx('rounded-t px-3 py-1.5 text-sm', kind === 'reply' ? 'bg-teal-700 font-medium text-white' : 'text-stone-600 hover:bg-stone-100')}
        >
          Відповідь клієнту
        </button>
        <button
          role="tab"
          aria-selected={kind === 'note'}
          onClick={() => setKind('note')}
          className={cx('rounded-t px-3 py-1.5 text-sm', kind === 'note' ? 'bg-amber-400 font-medium text-amber-950' : 'text-stone-600 hover:bg-stone-100')}
        >
          Внутрішня нотатка
        </button>
        <span className="ml-auto pb-1 text-xs text-stone-500">
          <Kbd>r</Kbd> відповідь · <Kbd>n</Kbd> нотатка · <Kbd>Ctrl</Kbd>+<Kbd>Enter</Kbd> надіслати
        </span>
      </div>
      {conflict && <ConcurrentReplyWarningModal conflict={conflict} busy={busy} onConfirm={() => void send(true)} onDismiss={onDismissConflict} />}
      <div className="p-3">
        {disabled ? (
          <Alert kind="info">{disabled}</Alert>
        ) : (
          <>
            <label htmlFor="editor" className="sr-only">
              {kind === 'reply' ? 'Текст відповіді клієнту' : 'Текст внутрішньої нотатки'}
            </label>
            <Textarea
              id="editor"
              ref={area}
              rows={6}
              value={body}
              placeholder={kind === 'reply' ? 'Відповідь піде клієнту листом (10 секунд можна скасувати)…' : 'Бачать лише співробітники…'}
              className={cx(kind === 'note' && 'bg-amber-50')}
              onChange={(e) => typing(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
            {error && (
              <div className="mt-2">
                <Alert>{error}</Alert>
              </div>
            )}
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {kind === 'reply' && statuses.length > 0 && (
                <Select aria-label="Статус після відправки" className="w-56" value={setStatus} onChange={(e) => setSetStatus(e.target.value)}>
                  <option value="">Статус не змінювати</option>
                  {statuses.map((s) => (
                    <option key={s} value={s}>
                      Після відправки: {STATUS_LABEL[s]}
                    </option>
                  ))}
                </Select>
              )}
              <span className="text-xs text-stone-400">{body ? 'Чернетку збережено' : ''}</span>
              <Button className="ml-auto" variant={kind === 'reply' ? 'primary' : 'secondary'} onClick={() => void send()} disabled={!body.trim() || busy}>
                {kind === 'reply' ? 'Надіслати клієнту' : 'Додати нотатку'}
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Shown when the server answered 409 TICKET_HAS_NEW_MESSAGES: the new messages, and an explicit choice.
 * Modal: nothing else on the page reacts until the agent decides. Enter = send anyway, Esc = go back and edit.
 */
function ConcurrentReplyWarningModal({ conflict, busy, onConfirm, onDismiss }: { conflict: Conflict; busy: boolean; onConfirm: () => void; onDismiss: () => void }) {
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => confirmRef.current?.focus(), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onDismiss();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onDismiss]);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-stone-900/40 p-4" onClick={onDismiss}>
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="conflict-title"
        className="max-h-[80vh] w-full max-w-lg overflow-y-auto rounded-lg border border-amber-300 bg-white p-5 text-sm shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="conflict-title" className="text-base font-semibold text-amber-900">
          Поки ви писали, у тікеті з’явилося нове повідомлення
        </h2>
        <p className="mt-1 text-stone-600">Перегляньте його. Ваша відповідь ще не надіслана.</p>
        <ul className="mt-3 space-y-2">
          {conflict.messages.map((m) => (
            <li key={m.id} className="rounded border border-amber-200 bg-amber-50 p-2">
              <div className="text-xs text-stone-500">
                {m.kind === 'customer' ? 'Клієнт' : (m.author.name ?? 'Співробітник')} · {fmtFull(m.createdAt)}
              </div>
              <div className="whitespace-pre-wrap">{m.body}</div>
            </li>
          ))}
        </ul>
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <Button size="sm" onClick={onDismiss}>
            Переглянути й змінити відповідь <Kbd>Esc</Kbd>
          </Button>
          <Button ref={confirmRef} variant="primary" size="sm" onClick={onConfirm} disabled={busy}>
            Усе одно надіслати
          </Button>
        </div>
      </div>
    </div>
  );
}
