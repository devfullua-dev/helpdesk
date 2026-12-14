'use client';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { api, ApiError, errorText, unwrap } from '@/api/client';
import { Button, cx, Spinner } from '@/components/ui';
import { NOTIFICATION_LABEL, ROLE_LABEL } from '@/lib/labels';
import { qk, useMe, useNotifications } from '@/lib/queries';
import { SocketProvider, useSocket, useSocketEvent } from '@/lib/socket';
import { fmt } from '@/lib/time';

const NAV = [
  { href: '/queue', label: 'Черга', roles: ['agent', 'lead', 'admin'] },
  { href: '/search', label: 'Пошук', roles: ['agent', 'lead', 'admin'] },
  { href: '/dashboard', label: 'Панель', roles: ['lead', 'admin'] },
  { href: '/reports', label: 'Звіт', roles: ['lead', 'admin'] },
  { href: '/admin', label: 'Адміністрування', roles: ['admin'] },
];

function LiveIndicator() {
  const { connected } = useSocket();
  return (
    <span className="flex items-center gap-1.5 text-xs text-stone-400" title={connected ? 'Оновлення наживо' : 'Перепідключення…'}>
      <span className={cx('size-2 rounded-full', connected ? 'bg-emerald-400' : 'animate-pulse bg-amber-400')} />
      {connected ? 'наживо' : 'офлайн'}
    </span>
  );
}

function ShiftToggle({ onShift }: { onShift: boolean }) {
  const qc = useQueryClient();
  const m = useMutation({
    mutationFn: (next: boolean) => unwrap(api.POST('/api/me/shift', { body: { onShift: next } })),
    onSuccess: (me) => {
      qc.setQueryData(qk.me, me);
      void qc.invalidateQueries({ queryKey: ['queue'] });
    },
  });
  return (
    <button
      type="button"
      onClick={() => m.mutate(!onShift)}
      disabled={m.isPending}
      aria-pressed={onShift}
      className={cx(
        'flex h-7 items-center gap-2 rounded-full px-3 text-xs font-medium ring-1 transition-colors',
        onShift ? 'bg-emerald-500/15 text-emerald-200 ring-emerald-400/40' : 'bg-white/5 text-stone-300 ring-white/15 hover:bg-white/10',
      )}
      title={onShift ? 'Вийти зі зміни: тікети без відповіді за останню годину повернуться в чергу' : 'Почати зміну: вам призначатимуться нові тікети'}
    >
      <span className={cx('size-2 rounded-full', onShift ? 'bg-emerald-400' : 'bg-stone-500')} />
      {onShift ? 'На зміні' : 'Не на зміні'}
    </button>
  );
}

function Notifications() {
  const qc = useQueryClient();
  const { data } = useNotifications();
  const [open, setOpen] = useState(false);
  useSocketEvent('notification', () => void qc.invalidateQueries({ queryKey: qk.notifications }));
  const read = useMutation({
    mutationFn: () => unwrap(api.POST('/api/notifications/read', { body: {} })),
    onSuccess: () => void qc.invalidateQueries({ queryKey: qk.notifications }),
  });
  const unread = data?.unread ?? 0;
  return (
    <div className="relative">
      <button type="button" onClick={() => setOpen((o) => !o)} className="relative flex h-7 items-center rounded px-2 text-xs text-stone-300 hover:bg-white/10" aria-expanded={open}>
        Сповіщення
        {unread > 0 && <span className="ml-1.5 rounded-full bg-red-500 px-1.5 text-[10px] font-semibold text-white tabular">{unread}</span>}
      </button>
      {open && (
        <div className="absolute right-0 z-30 mt-2 w-96 overflow-hidden rounded-lg border border-stone-200 bg-white text-stone-800 shadow-xl">
          <div className="flex items-center justify-between border-b border-stone-200 px-3 py-2 text-xs">
            <span className="font-semibold">Сповіщення</span>
            <Button size="sm" variant="ghost" onClick={() => read.mutate()} disabled={unread === 0}>
              Позначити прочитаними
            </Button>
          </div>
          <ul className="max-h-96 overflow-y-auto text-sm">
            {(data?.items ?? []).length === 0 && <li className="px-3 py-6 text-center text-stone-500">Порожньо</li>}
            {(data?.items ?? []).map((n) => (
              <li key={n.id} className={cx('border-b border-stone-100 px-3 py-2 last:border-0', !n.readAt && 'bg-amber-50')}>
                <Link href={n.ticketId ? `/tickets/${n.ticketId}` : '#'} onClick={() => setOpen(false)} className="block">
                  <div className="flex justify-between gap-2">
                    <span className={cx('font-medium', n.type === 'sla_breached' && 'text-red-700')}>{NOTIFICATION_LABEL[n.type] ?? n.type}</span>
                    <span className="text-xs text-stone-500">{fmt(n.createdAt)}</span>
                  </div>
                  <div className="truncate text-xs text-stone-600">
                    {String(n.data.ref ?? '')} {String(n.data.subject ?? '')}
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function Shell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const qc = useQueryClient();
  const { data: me } = useMe();
  useSocketEvent('agents.changed', () => {
    void qc.invalidateQueries({ queryKey: qk.me });
    void qc.invalidateQueries({ queryKey: qk.agents });
  });
  const logout = async () => {
    await api.POST('/api/auth/logout').catch(() => undefined);
    qc.clear();
    router.replace('/login');
  };
  if (!me) return null;
  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-20 bg-stone-900 text-stone-100">
        <div className="mx-auto flex h-12 max-w-[1500px] items-center gap-6 px-4">
          <Link href="/queue" className="font-mono text-sm font-semibold tracking-wide text-teal-300">
            HELPDESK
          </Link>
          <nav className="flex items-center gap-1 text-sm">
            {NAV.filter((n) => n.roles.includes(me.role)).map((n) => (
              <Link
                key={n.href}
                href={n.href}
                className={cx('rounded px-2.5 py-1', pathname.startsWith(n.href) ? 'bg-white/10 text-white' : 'text-stone-400 hover:text-white')}
              >
                {n.label}
              </Link>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-3">
            <LiveIndicator />
            <ShiftToggle onShift={me.onShift} />
            <span className="text-xs text-stone-400 tabular" title="Відкриті тікети / ліміт">
              {me.openCount}/{me.maxOpenTickets}
            </span>
            <Notifications />
            <span className="text-xs text-stone-300">
              {me.name} · <span className="text-stone-500">{ROLE_LABEL[me.role]}</span>
            </span>
            <Button size="sm" variant="ghost" className="text-stone-300 hover:bg-white/10" onClick={() => void logout()}>
              Вийти
            </Button>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-[1500px] p-4">{children}</main>
    </div>
  );
}

/** Staff area: needs a session; everything inside shares one live socket. */
export default function StaffLayout({ children }: { children: ReactNode }) {
  const { data, error, isLoading } = useMe();
  const router = useRouter();
  const pathname = usePathname();
  useEffect(() => {
    if (error instanceof ApiError && error.status === 401) router.replace(`/login?next=${encodeURIComponent(pathname + window.location.search)}`);
  }, [error, router, pathname]);
  if (isLoading || (error instanceof ApiError && error.status === 401)) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <Spinner />
      </div>
    );
  }
  if (error) return <div className="p-8 text-sm text-red-700">{errorText(error)}</div>;
  if (!data) return null;
  return (
    <SocketProvider>
      <Shell>{children}</Shell>
    </SocketProvider>
  );
}
