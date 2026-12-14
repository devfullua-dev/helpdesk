'use client';
import { CreateTicketFormSchema, LANGUAGES, MAX_ATTACHMENTS_BYTES } from '@helpdesk/shared';
import { useState, type FormEvent } from 'react';
import { Alert, Button, Field, Input, Select, Textarea } from '@/components/ui';
import { serverErrors, validate, type FieldErrors } from '@/lib/form';
import { LANG_LABEL } from '@/lib/labels';
import { ApiError } from '@/api/client';

/** Public contact form. Multipart (fields + files), so it posts with fetch directly. */
export default function SupportPage() {
  const [v, setV] = useState({ email: '', name: '', subject: '', body: '', language: '' });
  const [files, setFiles] = useState<File[]>([]);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [message, setMessage] = useState<string | null>(null);
  const [created, setCreated] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const total = files.reduce((s, f) => s + f.size, 0);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setMessage(null);
    const r = validate(CreateTicketFormSchema, { ...v, name: v.name || undefined, language: v.language || undefined });
    const errs = r.ok ? {} : r.errors;
    if (total > MAX_ATTACHMENTS_BYTES) errs.files = 'Вкладення разом більші за 10 МБ';
    setErrors(errs);
    if (!r.ok || errs.files) return;
    const form = new FormData();
    for (const [k, val] of Object.entries(r.data)) if (val !== undefined) form.append(k, String(val));
    files.forEach((f) => form.append('files', f, f.name));
    setBusy(true);
    try {
      const res = await fetch('/api/public/tickets', { method: 'POST', body: form });
      const json = (await res.json()) as { ref?: string; error?: { code: string; message: string; details?: Record<string, unknown> }; requestId?: string };
      if (!res.ok || !json.ref) throw new ApiError(res.status, json.error?.code ?? 'INTERNAL', json.error?.message ?? 'Помилка', json.error?.details, json.requestId);
      setCreated(json.ref);
    } catch (err) {
      const s = serverErrors(err);
      setErrors(s.fields);
      setMessage(s.message ?? (err instanceof ApiError ? null : 'Немає зв’язку з сервером'));
    } finally {
      setBusy(false);
    }
  };

  if (created) {
    return (
      <main className="mx-auto max-w-xl p-8">
        <Alert kind="info">
          Звернення <b className="font-mono">{created}</b> прийнято. Ми надіслали лист із номером і посиланням на переписку на {v.email}.
        </Alert>
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-2xl p-6 sm:p-10">
      <div className="font-mono text-xs uppercase tracking-[0.2em] text-teal-700">Служба підтримки</div>
      <h1 className="mt-1 text-2xl font-semibold">Нове звернення</h1>
      <p className="mt-1 text-sm text-stone-600">Відповідь прийде на вашу пошту; переписку можна буде відкрити за посиланням без пароля.</p>
      <form onSubmit={submit} noValidate className="mt-6 space-y-4 rounded-lg border border-stone-200 bg-white p-5">
        {message && <Alert>{message}</Alert>}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Ваш email" htmlFor="email" error={errors.email}>
            <Input id="email" type="email" autoComplete="email" value={v.email} aria-invalid={!!errors.email} onChange={(e) => setV({ ...v, email: e.target.value })} />
          </Field>
          <Field label="Ім’я (необов’язково)" htmlFor="name" error={errors.name}>
            <Input id="name" autoComplete="name" value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} />
          </Field>
        </div>
        <Field label="Тема" htmlFor="subject" error={errors.subject}>
          <Input id="subject" value={v.subject} aria-invalid={!!errors.subject} onChange={(e) => setV({ ...v, subject: e.target.value })} />
        </Field>
        <Field label="Опишіть проблему" htmlFor="body" error={errors.body}>
          <Textarea id="body" rows={8} value={v.body} aria-invalid={!!errors.body} onChange={(e) => setV({ ...v, body: e.target.value })} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Мова відповіді" htmlFor="language" error={errors.language} hint="Порожньо — визначимо за текстом">
            <Select id="language" value={v.language} onChange={(e) => setV({ ...v, language: e.target.value })}>
              <option value="">автоматично</option>
              {LANGUAGES.map((l) => (
                <option key={l} value={l}>
                  {LANG_LABEL[l]}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Вкладення (до 10 МБ разом)" htmlFor="files" error={errors.files} hint={files.length ? `${files.length} файл(и), ${(total / 1024 / 1024).toFixed(1)} МБ` : undefined}>
            <Input id="files" type="file" multiple onChange={(e) => setFiles(Array.from(e.target.files ?? []))} />
          </Field>
        </div>
        <Button type="submit" variant="primary" disabled={busy}>
          {busy ? 'Надсилаємо…' : 'Надіслати звернення'}
        </Button>
      </form>
    </main>
  );
}
