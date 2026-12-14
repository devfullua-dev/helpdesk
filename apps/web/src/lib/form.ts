import type { z } from 'zod';
import { ApiError } from '@/api/client';

export type FieldErrors = Record<string, string>;

/** Zod issues → { 'path.to.field': message } (first message per field). */
export function zodErrors(error: z.ZodError): FieldErrors {
  const out: FieldErrors = {};
  for (const i of error.issues) {
    const path = i.path.map(String).join('.');
    out[path] ??= i.message;
  }
  return out;
}

/** Validates on the client with the same schema the server uses; server errors land on the same fields. */
export function validate<T extends z.ZodType>(schema: T, value: unknown): { ok: true; data: z.output<T> } | { ok: false; errors: FieldErrors } {
  const r = schema.safeParse(value);
  return r.success ? { ok: true, data: r.data } : { ok: false, errors: zodErrors(r.error) };
}

export function serverErrors(err: unknown): { fields: FieldErrors; message: string | null } {
  if (err instanceof ApiError) {
    const fields = err.fieldErrors();
    return { fields, message: Object.keys(fields).length ? null : err.message };
  }
  return { fields: {}, message: 'Щось пішло не так' };
}

/** First error whose path starts with `prefix` (e.g. any error inside calendar.weekly.2). */
export function errorAt(errors: FieldErrors, prefix: string): string | undefined {
  if (errors[prefix]) return errors[prefix];
  const key = Object.keys(errors).find((k) => k.startsWith(`${prefix}.`));
  return key ? errors[key] : undefined;
}
