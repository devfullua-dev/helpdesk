'use client';
import { CustomerReplySchema } from '@helpdesk/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { use, useEffect, useRef, useState, type FormEvent } from 'react';
import { io } from 'socket.io-client';
import { api, errorText, unwrap, type Schemas } from '@/api/client';
import { Conversation } from '@/components/ticket/messages';
import { Alert, Button, Field, Spinner, StatusBadge, Textarea } from '@/components/ui';
import { serverErrors, validate, type FieldErrors } from '@/lib/form';
import { socketPath } from '@/lib/socket';
import { fmtFull } from '@/lib/time';

type Portal = Schemas['PortalView'];

/**
 * Customer page from the e-mail link. Live: the socket is scoped to this ticket only and carries
 * public events without data; on any event — and after a reconnect, from the last seen event id —
 * the page refetches, so it never shows a stale conversation.
 */
export default function PortalPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = use(params);
  const qc = useQueryClient();
  const key = ['portal', token];
  const q = useQuery({ queryKey: key, queryFn: () => unwrap(api.GET('/api/public/t/{token}', { params: { path: { token } } })), retry: false });
  const lastEventId = useRef(0);
  const [body, setBody] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [live, setLive] = useState(false);

  useEffect(() => {
    if (q.data) lastEventId.current = Math.max(lastEventId.current, q.data.lastEventId);
  }, [q.data]);

  useEffect(() => {
    const s = io({ path: socketPath(), transports: ['websocket'], auth: { portalToken: token } });
    let connectedBefore = false;
    const refetch = () => void qc.invalidateQueries({ queryKey: ['portal', token] });
    s.on('connect', () => {
      setLive(true);
      if (connectedBefore) {
        s.emit('sync', { after: lastEventId.current }, (ack: { ok: boolean; data?: { items: { id: number }[] } }) => {
          if (ack?.ok && ack.data && ack.data.items.length > 0) refetch();
        });
      }
      connectedBefore = true;
    });
    s.on('disconnect', () => setLive(false));
    s.on('portal.event', (e: { id: number }) => {
      if (e.id > lastEventId.current) refetch();
    });
    s.on('error.auth', () => refetch());
    return () => {
      s.disconnect();
    };
  }, [token, qc]);

  const send = async (e: FormEvent) => {
    e.preventDefault();
    setMessage(null);
    const r = validate(CustomerReplySchema, { body });
    if (!r.ok) return setErrors(r.errors);
    setErrors({});
    setBusy(true);
    try {
      await unwrap(api.POST('/api/public/t/{token}/messages', { params: { path: { token } }, body: r.data }));
      setBody('');
      await qc.invalidateQueries({ queryKey: key });
    } catch (err) {
      const s = serverErrors(err);
      setErrors(s.fields);
      setMessage(s.message);
    } finally {
      setBusy(false);
    }
  };

  if (q.isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <Spinner />
      </div>
    );
  }
  if (q.error || !q.data) {
    return (
      <main className="mx-auto max-w-xl p-8">
        <Alert>{q.error ? errorText(q.error) : 'Посилання недійсне'}</Alert>
        <p className="mt-4 text-sm text-stone-600">
          Можна <a href="/support" className="text-teal-700 underline">створити нове звернення</a>.
        </p>
      </main>
    );
  }
  const d: Portal = q.data;
  return (
    <main className="mx-auto max-w-3xl space-y-4 p-6">
      <header>
        <div className="flex items-center gap-2 text-sm text-stone-500">
          <span className="font-mono">{d.ticket.ref}</span>
          <StatusBadge status={d.ticket.status} />
          <span className="ml-auto flex items-center gap-1 text-xs">
            <span className={live ? 'size-2 rounded-full bg-emerald-500' : 'size-2 rounded-full bg-stone-300'} /> {live ? 'оновлюється наживо' : 'офлайн'}
          </span>
        </div>
        <h1 className="mt-1 text-xl font-semibold">{d.ticket.subject}</h1>
        <p className="text-xs text-stone-500">Створено {fmtFull(d.ticket.createdAt)}</p>
      </header>
      <Conversation messages={d.messages} staff={false} attachmentHref={(id) => `/api/public/t/${token}/attachments/${id}`} />
      {d.ticket.closed ? (
        <Alert kind="info">
          Звернення закрито. Якщо питання залишилось — відповідайте на лист або <a href="/support" className="underline">створіть нове звернення</a>.
        </Alert>
      ) : (
        <form onSubmit={send} noValidate className="space-y-2 rounded-lg border border-stone-200 bg-white p-4">
          {message && <Alert>{message}</Alert>}
          <Field label="Ваша відповідь" htmlFor="reply" error={errors.body}>
            <Textarea id="reply" rows={5} value={body} aria-invalid={!!errors.body} onChange={(e) => setBody(e.target.value)} />
          </Field>
          <Button type="submit" variant="primary" disabled={busy}>
            Надіслати
          </Button>
        </form>
      )}
    </main>
  );
}
