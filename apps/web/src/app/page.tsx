import Link from 'next/link';

export default function HomePage() {
  return (
    <main className="mx-auto flex min-h-screen max-w-3xl flex-col justify-center gap-8 p-8">
      <div>
        <div className="font-mono text-xs uppercase tracking-[0.2em] text-teal-700">Helpdesk</div>
        <h1 className="mt-2 text-3xl font-semibold">Служба підтримки</h1>
        <p className="mt-2 text-stone-600">Напишіть нам листом на support@support.local або заповніть форму — відповімо якнайшвидше.</p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Link href="/support" className="rounded-lg border border-stone-200 bg-white p-5 hover:border-teal-600">
          <div className="font-semibold">Звернутися до підтримки</div>
          <div className="mt-1 text-sm text-stone-600">Тема, опис, вкладення до 10 МБ</div>
        </Link>
        <Link href="/login" className="rounded-lg border border-stone-200 bg-white p-5 hover:border-teal-600">
          <div className="font-semibold">Вхід для співробітників</div>
          <div className="mt-1 text-sm text-stone-600">Черга, тікети, звіти</div>
        </Link>
      </div>
    </main>
  );
}
