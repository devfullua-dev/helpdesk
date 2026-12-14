import { DateTime } from 'luxon';

/** Local wall-clock time in a zone → epoch ms (test helper). */
export function at(iso: string, zone: string): number {
  const dt = DateTime.fromISO(iso, { zone });
  if (!dt.isValid) throw new Error(`bad date ${iso}`);
  return dt.toMillis();
}

/** Epoch ms → local ISO without ms, e.g. `2027-01-18T11:00+02:00`. */
export function local(ms: number | null, zone: string): string | null {
  if (ms === null) return null;
  return DateTime.fromMillis(ms, { zone }).toISO({ suppressMilliseconds: true, suppressSeconds: true });
}
