'use client';
import { zodResolver } from '@hookform/resolvers/zod';
import { LoginSchema, type LoginInput } from '@helpdesk/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { useForm } from 'react-hook-form';
import { api, ApiError, errorText, unwrap } from '@/api/client';
import { Alert, Button, Field, Input } from '@/components/ui';

function LoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  const qc = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const { register, handleSubmit, setError: setFieldError, formState } = useForm<LoginInput>({ resolver: zodResolver(LoginSchema) });

  const onSubmit = handleSubmit(async (values) => {
    setError(null);
    try {
      const res = await unwrap(api.POST('/api/auth/login', { body: values }));
      qc.setQueryData(['me'], res.user);
      const next = params.get('next');
      router.replace(next && next.startsWith('/') ? next : res.user.role === 'lead' ? '/dashboard' : '/queue');
    } catch (err) {
      if (err instanceof ApiError && err.code === 'VALIDATION_FAILED') {
        for (const [path, message] of Object.entries(err.fieldErrors())) setFieldError(path as keyof LoginInput, { message });
      } else setError(errorText(err));
    }
  });

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-4">
      {error && <Alert>{error}</Alert>}
      <Field label="Email" htmlFor="email" error={formState.errors.email?.message}>
        <Input id="email" type="email" autoComplete="username" autoFocus aria-invalid={!!formState.errors.email} {...register('email')} />
      </Field>
      <Field label="Пароль" htmlFor="password" error={formState.errors.password?.message}>
        <Input id="password" type="password" autoComplete="current-password" aria-invalid={!!formState.errors.password} {...register('password')} />
      </Field>
      <Button type="submit" variant="primary" className="w-full" disabled={formState.isSubmitting}>
        {formState.isSubmitting ? 'Вхід…' : 'Увійти'}
      </Button>
    </form>
  );
}

export default function LoginPage() {
  return (
    <main className="flex min-h-screen items-center justify-center p-6">
      <div className="w-full max-w-sm">
        <div className="mb-6">
          <div className="font-mono text-xs uppercase tracking-[0.2em] text-teal-700">Helpdesk</div>
          <h1 className="mt-1 text-2xl font-semibold">Вхід для співробітників</h1>
          <p className="mt-1 text-sm text-stone-600">Клієнтам пароль не потрібен — посилання на звернення приходить листом.</p>
        </div>
        <div className="rounded-lg border border-stone-200 bg-white p-5 shadow-sm">
          <Suspense>
            <LoginForm />
          </Suspense>
        </div>
      </div>
    </main>
  );
}
