/**
 * Rule durations and mail settings. Read from the environment on every call so tests can change
 * them; defaults are the values from the brief.
 */
function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
  return n;
}

export const rules = {
  undoSendMs: () => num('UNDO_SEND_SECONDS', 10) * 1000,
  autocloseAfterMs: () => num('AUTOCLOSE_AFTER_HOURS', 72) * 3_600_000,
  surveyTtlMs: () => num('SURVEY_TTL_HOURS', 168) * 3_600_000,
  magicLinkTtlMs: () => num('MAGIC_LINK_TTL_DAYS', 30) * 86_400_000,
  /** agent leaving the shift keeps tickets they answered within this window */
  shiftKeepWindowMs: () => num('SHIFT_KEEP_WINDOW_MINUTES', 60) * 60_000,
  warnRatio: () => num('SLA_WARN_RATIO', 0.8),
  /** a warning/breach fired this much after its due instant is marked "late" (caught up) */
  lateAfterMs: () => num('SLA_LATE_AFTER_SECONDS', 60) * 1000,
  supportDomain: () => process.env.SUPPORT_DOMAIN ?? 'support.local',
  supportAddress: () => process.env.SUPPORT_ADDRESS ?? `support@${process.env.SUPPORT_DOMAIN ?? 'support.local'}`,
  publicUrl: () => (process.env.PUBLIC_URL ?? 'http://localhost:8090').replace(/\/$/, ''),
};
