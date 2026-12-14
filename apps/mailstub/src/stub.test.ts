import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import nodemailer from 'nodemailer';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Chaos } from './chaos';
import { autoResponse } from './inbound';
import { createHttpServer, HttpDeps, sendInbound } from './http';
import { createSmtpServer } from './smtp';
import { MailStore } from './store';

const store = new MailStore();
const chaos = new Chaos(false);
const received: { url: string; body: Record<string, unknown>; secret: string | undefined }[] = [];
let helpdesk: Server;
let http: Server;
let smtpPort = 0;
let httpUrl = '';
let deps: HttpDeps;
const accepted: string[] = [];

const port = (s: { address(): AddressInfo | string | null }) => (s.address() as AddressInfo).port;

beforeAll(async () => {
  // a fake helpdesk with two "api copies" (two paths on one server)
  helpdesk = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      received.push({ url: req.url ?? '', body: JSON.parse(raw), secret: req.headers['x-inbound-secret'] as string | undefined });
      res.writeHead(202).end('{}');
    });
  });
  await new Promise<void>((r) => helpdesk.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${port(helpdesk)}`;
  deps = { store, chaos, inboundUrls: [`${base}/a`, `${base}/b`], inboundSecret: 's3cret', supportAddress: 'support@support.local' };
  const smtp = createSmtpServer(store, chaos, (m) => accepted.push(m.messageId));
  await new Promise<void>((r) => smtp.listen(0, '127.0.0.1', r));
  smtpPort = port(smtp.server);
  http = createHttpServer(deps);
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  httpUrl = `http://127.0.0.1:${port(http)}`;
});

afterAll(() => {
  helpdesk.close();
  http.close();
});

beforeEach(() => {
  store.clear();
  chaos.reset(false);
  received.length = 0;
  accepted.length = 0;
});

const transport = () =>
  nodemailer.createTransport({ host: '127.0.0.1', port: smtpPort, secure: false, ignoreTLS: true, pool: false });

async function send(i: number, messageId = `<out-${i}@support.local>`) {
  return transport().sendMail({ from: 'support@support.local', to: `c${i}@example.com`, subject: `Re: тема ${i}`, text: `тіло ${i}`, messageId, headers: { 'X-Ticket': String(i) } });
}

describe('SMTP sink', () => {
  it('stores mail with headers; the page and the API list it', async () => {
    await send(1);
    const list = (await (await fetch(`${httpUrl}/api/messages?to=c1@example.com`)).json()) as { subject: string; headers: Record<string, string>; deliveries: number }[];
    expect(list).toHaveLength(1);
    expect(list[0]!.subject).toBe('Re: тема 1');
    expect(list[0]!.headers['x-ticket']).toBe('1');
    expect(list[0]!.deliveries).toBe(1);
    const page = await (await fetch(httpUrl)).text();
    expect(page).toContain('Re: тема 1');
    expect(page).toContain('message-id');
  });

  it('chaos: every 10th SMTP transaction fails with a temporary 451; a retry with the same Message-ID is not a duplicate', async () => {
    chaos.reset(true);
    const failures: number[] = [];
    for (let i = 1; i <= 20; i++) {
      try {
        await send(i);
      } catch (err) {
        expect((err as { responseCode: number }).responseCode).toBe(451);
        failures.push(i);
        await send(i); // the sender retries
      }
    }
    expect(failures).toEqual([10, 19]); // the 10th and the 20th transaction (the retry of #10 was the 11th)
    const all = store.listOutgoing();
    expect(all).toHaveLength(20);
    expect(all.every((m) => m.deliveries === 1)).toBe(true);
  });

  it('a mail delivered twice is counted (and flagged on the page)', async () => {
    await send(1, '<same@support.local>');
    await send(1, '<same@support.local>');
    expect(store.listOutgoing()[0]!.deliveries).toBe(2);
    expect(accepted).toEqual(['<same@support.local>']);
  });
});

describe('inbound into the helpdesk', () => {
  it('POST /api/inbound sends one copy normally, with the shared secret and a generated Message-ID', async () => {
    const res = await fetch(`${httpUrl}/api/inbound`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from: 'olena@customer.example', subject: 'Допоможіть', text: 'Не працює' }),
    });
    expect(res.status).toBe(201);
    expect(received).toHaveLength(1);
    expect(received[0]!.secret).toBe('s3cret');
    expect(received[0]!.body).toMatchObject({ from: 'olena@customer.example', to: 'support@support.local', subject: 'Допоможіть' });
    expect(String(received[0]!.body.messageId)).toMatch(/^<.+@customer\.example>$/);
  });

  it('chaos: the same mail goes to both api copies at once', async () => {
    chaos.reset(true);
    await sendInbound(deps, { from: 'a@customer.example', subject: 'x', text: 'y' });
    expect(received.map((r) => r.url).sort()).toEqual(['/a', '/b']);
    expect(received[0]!.body.messageId).toBe(received[1]!.body.messageId);
  });

  it('the HTML form posts and redirects back', async () => {
    const res = await fetch(`${httpUrl}/api/inbound`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ from: 'f@customer.example', subject: 'з форми', text: 'текст', inReplyTo: '<x@support.local>' }).toString(),
      redirect: 'manual',
    });
    expect(res.status).toBe(303);
    expect(received[0]!.body).toMatchObject({ inReplyTo: '<x@support.local>', references: ['<x@support.local>'] });
  });

  it('validates input', async () => {
    const res = await fetch(`${httpUrl}/api/inbound`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"from":"x@y"}' });
    expect(res.status).toBe(400);
  });

  it('chaos auto-responses: every 5th mail to a customer, alternating auto-reply and bounce', () => {
    chaos.reset(true);
    const kinds = Array.from({ length: 20 }, () => chaos.nextAutoResponse());
    expect(kinds.filter(Boolean)).toEqual(['auto_reply', 'bounce', 'auto_reply', 'bounce']);
    const original = store.addOutgoing({ messageId: '<o@support.local>', from: 'support@support.local', to: ['c@example.com'], subject: 'Re: x', text: '', headers: {} });
    expect(autoResponse('auto_reply', original, 'support@support.local')).toMatchObject({
      from: 'c@example.com',
      inReplyTo: '<o@support.local>',
      headers: { 'auto-submitted': 'auto-replied' },
    });
    expect(autoResponse('bounce', original, 'support@support.local')).toMatchObject({
      from: 'mailer-daemon@mx.customer.example',
      headers: { 'content-type': expect.stringContaining('multipart/report') },
    });
  });
});
