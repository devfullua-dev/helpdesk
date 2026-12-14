import { expect, request as pwRequest, type APIRequestContext, type Browser, type Page } from '@playwright/test';

export const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:8091';
export const MAIL = process.env.E2E_MAIL_URL ?? 'http://localhost:8027';
export const PASSWORD = 'password123';

/** Unique marker per test run: keeps subjects and customer addresses apart across reruns. */
export const runId = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;

export async function staffApi(email: string): Promise<APIRequestContext> {
  const ctx = await pwRequest.newContext({ baseURL: BASE });
  const res = await ctx.post('/api/auth/login', { data: { email, password: PASSWORD } });
  expect(res.status(), `login ${email}`).toBe(200);
  return ctx;
}

/** A browser page signed in through the real login form. */
export async function staffPage(browser: Browser, email: string): Promise<Page> {
  const context = await browser.newContext({ baseURL: BASE });
  const page = await context.newPage();
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Пароль').fill(PASSWORD);
  await page.getByRole('button', { name: 'Увійти' }).click();
  await page.waitForURL((u) => !u.pathname.startsWith('/login'));
  return page;
}

export async function customerPage(browser: Browser, url: string): Promise<Page> {
  const context = await browser.newContext({ baseURL: BASE });
  const page = await context.newPage();
  await page.goto(url);
  return page;
}

export async function json<T>(res: { ok(): boolean; status(): number; json(): Promise<unknown>; text(): Promise<string> }): Promise<T> {
  if (!res.ok()) throw new Error(`HTTP ${res.status()}: ${await res.text()}`);
  return (await res.json()) as T;
}

interface StubMail {
  id: number;
  to: string[];
  subject: string;
  text: string;
  headers: Record<string, string>;
}

/** Waits until the mail stub has received an outgoing mail matching `match`. */
export async function waitForMail(to: string, match: (m: StubMail) => boolean, timeoutMs = 30_000): Promise<StubMail> {
  const ctx = await pwRequest.newContext();
  try {
    let found: StubMail | undefined;
    await expect
      .poll(
        async () => {
          const list = await json<StubMail[] | { items: StubMail[] }>(await ctx.get(`${MAIL}/api/messages?to=${encodeURIComponent(to)}`));
          found = (Array.isArray(list) ? list : list.items).find(match);
          return Boolean(found);
        },
        { timeout: timeoutMs, intervals: [500] },
      )
      .toBe(true);
    return found!;
  } finally {
    await ctx.dispose();
  }
}

export async function listMail(to: string): Promise<StubMail[]> {
  const ctx = await pwRequest.newContext();
  try {
    const list = await json<StubMail[] | { items: StubMail[] }>(await ctx.get(`${MAIL}/api/messages?to=${encodeURIComponent(to)}`));
    return Array.isArray(list) ? list : list.items;
  } finally {
    await ctx.dispose();
  }
}

/** A customer writes to the support address: goes through the stub like real mail. */
export async function sendInbound(mail: { from: string; to: string; subject: string; text: string }): Promise<void> {
  const ctx = await pwRequest.newContext();
  try {
    await json(await ctx.post(`${MAIL}/api/inbound`, { data: mail }));
  } finally {
    await ctx.dispose();
  }
}

export const linkIn = (text: string, path: '/t/' | '/survey/') => {
  const m = new RegExp(`https?://[^\\s]+${path.replace(/\//g, '\\/')}[A-Za-z0-9_-]+`).exec(text);
  if (!m) throw new Error(`no ${path} link in mail`);
  return new URL(m[0]).pathname;
};

interface Detail {
  ticket: { id: number; ref: string; status: string; teamId: number; assignee: { id: number; name: string | null } | null };
}
interface Agent {
  id: number;
  email: string;
  name: string;
  role: string;
  teamIds: number[];
  onShift: boolean;
}

export async function ticketDetail(api: APIRequestContext, id: number): Promise<Detail['ticket']> {
  return (await json<Detail>(await api.get(`/api/tickets/${id}`))).ticket;
}

/** Waits for the ticket to be auto-assigned and returns the assignee's login. */
export async function assigneeOf(api: APIRequestContext, id: number): Promise<Agent> {
  let assigneeId: number | null = null;
  await expect
    .poll(
      async () => {
        assigneeId = (await ticketDetail(api, id)).assignee?.id ?? null;
        return assigneeId;
      },
      { timeout: 20_000, message: 'ticket gets an agent' },
    )
    .not.toBeNull();
  const agents = await json<Agent[]>(await api.get('/api/agents'));
  return agents.find((a) => a.id === assigneeId)!;
}

export async function findTicketBySubject(api: APIRequestContext, marker: string): Promise<number> {
  let id = 0;
  await expect
    .poll(
      async () => {
        const r = await json<{ items: { id: number; subject: string }[] }>(await api.get(`/api/tickets/search?q=${encodeURIComponent(marker)}`));
        id = r.items.find((t) => t.subject.includes(marker))?.id ?? 0;
        return id;
      },
      { timeout: 20_000, message: `ticket "${marker}" appears` },
    )
    .toBeGreaterThan(0);
  return id;
}

/** Public contact form (same endpoint the /support page posts to). */
export async function createFormTicket(fields: { email: string; subject: string; body: string }): Promise<{ id: number; ref: string }> {
  const ctx = await pwRequest.newContext({ baseURL: BASE });
  try {
    return await json<{ id: number; ref: string }>(await ctx.post('/api/public/tickets', { multipart: fields }));
  } finally {
    await ctx.dispose();
  }
}
