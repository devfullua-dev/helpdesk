'use client';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Suspense, useEffect, useState } from 'react';
import { api, errorText, unwrap } from '@/api/client';
import { TicketTable } from '@/components/ticket-table';
import { Alert, Card, Input, Select, Spinner } from '@/components/ui';
import { asStatus, STATUS_LABEL } from '@/lib/labels';
import { qk } from '@/lib/queries';
import { syncServerNow } from '@/lib/time';
import { useUrlState } from '@/lib/url';

function SearchView() {
  const { params, set } = useUrlState();
  const q = params.get('q') ?? '';
  const status = asStatus(params.get('status'));
  const [text, setText] = useState(q);
  useEffect(() => setText(q), [q]);

  // typing updates the URL (replace, so "Back" leaves the page instead of stepping through letters)
  useEffect(() => {
    const id = setTimeout(() => {
      if (text.trim() !== q) set({ q: text.trim() || null }, { replace: true });
    }, 300);
    return () => clearTimeout(id);
  }, [text, q, set]);

  const query = { q, status, limit: 50 };
  const res = useQuery({
    queryKey: qk.search(query),
    enabled: q.length >= 2,
    queryFn: async () => {
      const started = performance.now();
      const r = await unwrap(api.GET('/api/tickets/search', { params: { query } }));
      syncServerNow(r.serverNow);
      return { ...r, tookMs: Math.round(performance.now() - started) };
    },
    placeholderData: keepPreviousData,
  });

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="mr-4 text-lg font-semibold">Пошук</h1>
        <Input
          autoFocus
          type="search"
          aria-label="Пошук"
          placeholder="Номер (HD-000123), email чи ім’я клієнта, слова з переписки"
          className="max-w-xl"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') set({ q: text.trim() || null });
            if (e.key === 'Escape' || e.key === 'ArrowDown') (e.target as HTMLInputElement).blur();
          }}
        />
        <Select aria-label="Статус" className="w-48" value={status ?? ''} onChange={(e) => set({ status: e.target.value || null })}>
          <option value="">Будь-який статус</option>
          {Object.entries(STATUS_LABEL).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </Select>
        {res.isFetching && <Spinner />}
        {res.data && <span className="text-xs text-stone-500 tabular">{res.data.items.length} · {res.data.tookMs} мс</span>}
      </div>
      {res.error && <Alert>{errorText(res.error)}</Alert>}
      <Card>
        {q.length < 2 ? (
          <div className="px-4 py-10 text-center text-sm text-stone-500">Введіть щонайменше 2 символи. Esc або ↓ — перейти до результатів.</div>
        ) : res.data ? (
          <TicketTable items={res.data.items} emptyText="Нічого не знайдено" />
        ) : (
          <div className="flex justify-center py-10">
            <Spinner />
          </div>
        )}
      </Card>
    </div>
  );
}

export default function SearchPage() {
  return (
    <Suspense>
      <SearchView />
    </Suspense>
  );
}
