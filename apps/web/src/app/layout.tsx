import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { Providers } from '@/components/providers';
import './globals.css';

export const metadata: Metadata = { title: { default: 'Helpdesk', template: '%s · Helpdesk' } };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="uk">
      <body className="min-h-screen bg-stone-100 text-stone-900 antialiased">
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
