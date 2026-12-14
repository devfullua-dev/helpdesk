'use client';
import { SurveyAnswerSchema } from '@helpdesk/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { use, useEffect, useState, type FormEvent } from 'react';
import { api, errorText, unwrap } from '@/api/client';
import { Alert, Button, cx, Field, Spinner, Textarea } from '@/components/ui';
import { serverErrors, validate, type FieldErrors } from '@/lib/form';
import { fmtFull } from '@/lib/time';

export default function SurveyPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = use(params);
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['survey', token], queryFn: () => unwrap(api.GET('/api/public/surveys/{token}', { params: { path: { token } } })), retry: false });
  const [rating, setRating] = useState<number | null>(null);
  const [comment, setComment] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [message, setMessage] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (q.data) {
      setRating(q.data.rating);
      setComment(q.data.comment ?? '');
    }
  }, [q.data]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSaved(false);
    const r = validate(SurveyAnswerSchema, { rating, comment: comment || undefined });
    if (!r.ok) return setErrors(r.errors);
    setErrors({});
    try {
      await unwrap(api.POST('/api/public/surveys/{token}', { params: { path: { token } }, body: r.data }));
      setSaved(true);
      void qc.invalidateQueries({ queryKey: ['survey', token] });
    } catch (err) {
      const s = serverErrors(err);
      setErrors(s.fields);
      setMessage(s.message);
    }
  };

  if (q.isLoading) return <div className="flex min-h-screen items-center justify-center"><Spinner /></div>;
  if (q.error || !q.data) return <main className="mx-auto max-w-xl p-8"><Alert>{q.error ? errorText(q.error) : 'Опитування не знайдено'}</Alert></main>;
  const s = q.data;
  return (
    <main className="mx-auto max-w-xl p-6 sm:p-10">
      <h1 className="text-xl font-semibold">Оцініть, будь ласка, відповідь</h1>
      <p className="mt-1 text-sm text-stone-600">
        Звернення <span className="font-mono">{s.ticketRef}</span>. Оцінку можна змінити до {fmtFull(s.expiresAt)}.
      </p>
      {s.expired ? (
        <div className="mt-6">
          <Alert kind="info">Термін опитування минув. Дякуємо!</Alert>
        </div>
      ) : (
        <form onSubmit={submit} noValidate className="mt-6 space-y-4 rounded-lg border border-stone-200 bg-white p-5">
          {message && <Alert>{message}</Alert>}
          {saved && <Alert kind="info">Дякуємо! Оцінку збережено.</Alert>}
          <fieldset>
            <legend className="text-xs font-semibold uppercase tracking-wide text-stone-600">Оцінка</legend>
            <div className="mt-2 flex gap-2" role="radiogroup">
              {[1, 2, 3, 4, 5].map((n) => (
                <button
                  key={n}
                  type="button"
                  role="radio"
                  aria-checked={rating === n}
                  aria-label={`${n} з 5`}
                  onClick={() => setRating(n)}
                  className={cx('size-11 rounded-md border text-lg font-semibold', rating === n ? 'border-teal-700 bg-teal-700 text-white' : 'border-stone-300 bg-white hover:border-teal-600')}
                >
                  {n}
                </button>
              ))}
            </div>
            {errors.rating && <p className="mt-1 text-xs text-red-700">{errors.rating}</p>}
          </fieldset>
          <Field label="Коментар (необов’язково)" htmlFor="comment" error={errors.comment}>
            <Textarea id="comment" rows={4} value={comment} onChange={(e) => setComment(e.target.value)} />
          </Field>
          <Button type="submit" variant="primary">
            {s.rating ? 'Змінити оцінку' : 'Надіслати оцінку'}
          </Button>
        </form>
      )}
    </main>
  );
}
