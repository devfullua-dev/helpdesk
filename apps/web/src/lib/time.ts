'use client';
import { useEffect, useState } from 'react';

/**
 * Server clock. Remaining SLA time is `dueAt − server now`, never the browser's clock: every list
 * and ticket response carries `serverNow`, we keep the offset and tick locally once a second.
 */
let offsetMs = 0;
const listeners = new Set<() => void>();

export function syncServerNow(serverNow: string | undefined): void {
  if (!serverNow) return;
  const next = new Date(serverNow).getTime() - Date.now();
  if (Math.abs(next - offsetMs) > 250) {
    offsetMs = next;
    listeners.forEach((l) => l());
  }
}

export function serverNowMs(): number {
  return Date.now() + offsetMs;
}

export function useServerNow(intervalMs = 1_000): number {
  const [now, setNow] = useState(() => serverNowMs());
  useEffect(() => {
    const tick = () => setNow(serverNowMs());
    const id = setInterval(tick, intervalMs);
    listeners.add(tick);
    return () => {
      clearInterval(id);
      listeners.delete(tick);
    };
  }, [intervalMs]);
  return now;
}

export function formatDuration(ms: number): string {
  const sign = ms < 0 ? '−' : '';
  let s = Math.floor(Math.abs(ms) / 1000);
  const d = Math.floor(s / 86_400);
  s -= d * 86_400;
  const h = Math.floor(s / 3600);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  s -= m * 60;
  if (d > 0) return `${sign}${d} д ${h} год`;
  if (h > 0) return `${sign}${h} год ${String(m).padStart(2, '0')} хв`;
  return `${sign}${m}:${String(s).padStart(2, '0')}`;
}

const dtf = new Intl.DateTimeFormat('uk-UA', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const dtfFull = new Intl.DateTimeFormat('uk-UA', { dateStyle: 'medium', timeStyle: 'short' });

export const fmt = (iso: string | null | undefined) => (iso ? dtf.format(new Date(iso)) : '—');
export const fmtFull = (iso: string | null | undefined) => (iso ? dtfFull.format(new Date(iso)) : '—');
