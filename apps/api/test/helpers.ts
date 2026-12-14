import type { INestApplication } from '@nestjs/common';
import { createPrisma, freezeClock, hashPassword, Prisma, PrismaClient, setClockOffset } from '@helpdesk/core';
import { AddressInfo } from 'node:net';
import { io, Socket } from 'socket.io-client';
import { createApp } from '../src/app.factory';

export const db: PrismaClient = createPrisma(process.env.DATABASE_URL, 5);
export const PASSWORD = 'password123';

export interface Node {
  app: INestApplication;
  url: string;
}

/** An api copy listening on a random port (two of them share Postgres and Redis like in compose). */
export async function startNode(instance: string): Promise<Node> {
  process.env.INSTANCE_ID = instance;
  const app = await createApp();
  app.useLogger(['error']);
  await app.listen(0, '127.0.0.1');
  const port = (app.getHttpServer().address() as AddressInfo).port;
  return { app, url: `http://127.0.0.1:${port}` };
}

export async function resetDb(): Promise<void> {
  const tables = await db.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await db.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);
  await setClockOffset(db, 0);
  await freezeClock(db, new Date('2027-01-18T10:00:00Z'));
}

const ALWAYS = Array.from({ length: 7 }, () => [{ start: '00:00', end: '24:00' }]);

export async function makeTeam(name: string) {
  return db.team.create({ data: { name, timezone: 'Europe/Kyiv', weekly: ALWAYS as unknown as Prisma.InputJsonValue, defaultLanguage: 'uk', dayLengthMinutes: 480 } });
}

let hash: string | null = null;
export async function makeUser(email: string, teamIds: number[], role: 'agent' | 'lead' | 'admin' = 'agent', opts: { onShift?: boolean; max?: number } = {}) {
  hash ??= await hashPassword(PASSWORD);
  return db.user.create({
    data: {
      email,
      name: email.split('@')[0]!,
      role,
      passwordHash: hash,
      onShift: opts.onShift ?? false,
      maxOpenTickets: opts.max ?? 20,
      languages: ['uk', 'en'],
      teams: { create: teamIds.map((teamId) => ({ teamId })) },
    },
  });
}

export async function routeAllTo(teamId: number) {
  await db.routingRule.deleteMany({});
  for (const [i, language] of ['uk', 'en', 'pl', 'ru'].entries()) {
    await db.routingRule.create({ data: { name: `all-${language}`, position: i, language, teamId } });
  }
}

export interface Res<T = Record<string, unknown>> {
  status: number;
  body: T;
  headers: Headers;
}

export async function call<T = Record<string, unknown>>(
  node: Node,
  method: string,
  path: string,
  opts: { token?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {},
): Promise<Res<T>> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined || opts.raw !== undefined) headers['content-type'] ??= 'application/json';
  const res = await fetch(`${node.url}/api${path}`, {
    method,
    headers,
    body: opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
  });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, body: body as T, headers: res.headers };
}

export async function login(node: Node, email: string): Promise<string> {
  const res = await call<{ token: string }>(node, 'POST', '/auth/login', { body: { email, password: PASSWORD } });
  if (res.status !== 200) throw new Error(`login ${email}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.token;
}

export function connect(node: Node, auth: Record<string, string>): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = io(node.url, { path: '/socket.io', auth, transports: ['websocket'], reconnection: false, forceNew: true });
    s.once('ready', () => resolve(s));
    s.once('error.auth', (e: { code: string }) => reject(Object.assign(new Error(e.code), e)));
    s.once('connect_error', reject);
  });
}

export function emitAck<T = { ok: boolean; data?: unknown; error?: { code: string } }>(s: Socket, event: string, payload: unknown): Promise<T> {
  return s.timeout(5_000).emitWithAck(event, payload) as Promise<T>;
}

/** Collects events of one kind on a socket. */
export function collect<T = Record<string, unknown>>(s: Socket, event: string): T[] {
  const out: T[] = [];
  s.on(event, (p: T) => out.push(p));
  return out;
}

export async function until(cond: () => boolean | Promise<boolean>, ms = 3_000, step = 25): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, step));
  }
  throw new Error('condition not met in time');
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
