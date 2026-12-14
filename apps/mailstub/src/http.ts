import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { Chaos } from './chaos';
import { compose, ComposeInput, deliver } from './inbound';
import { MailStore } from './store';
import { renderPage } from './page';

export interface HttpDeps {
  store: MailStore;
  chaos: Chaos;
  inboundUrls: string[];
  inboundSecret: string;
  supportAddress: string;
}

async function readJson(req: IncomingMessage, limit = 20 * 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw Object.assign(new Error('Payload too large'), { status: 413 });
    chunks.push(c as Buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  const type = req.headers['content-type'] ?? '';
  if (type.includes('application/x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(raw));
  return JSON.parse(raw);
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/** Sends one inbound mail into the helpdesk (with the chaos-mode double delivery) and logs it. */
export async function sendInbound(deps: HttpDeps, input: ComposeInput, kind: 'manual' | 'auto_reply' | 'bounce' = 'manual') {
  const payload = compose(input, deps.supportAddress);
  const copies = deps.chaos.inboundCopies();
  const results = await deliver(payload, deps.inboundUrls, copies, deps.inboundSecret);
  return deps.store.logInbound({ messageId: payload.messageId, from: payload.from, to: payload.to, subject: payload.subject, kind, copies, results });
}

/**
 * HTTP side of the stub:
 *   GET  /                      page: outgoing mail with headers, inbound form, inbound log
 *   GET  /api/messages?to=&subject=   outgoing mail (newest first) — used by tests
 *   GET  /api/messages/:id
 *   DELETE /api/messages        clear everything
 *   POST /api/inbound           send an inbound mail into the helpdesk (JSON or form)
 *   GET  /api/inbound           inbound log
 *   GET|POST /api/chaos         chaos state / { enabled } toggle at runtime
 */
export function createHttpServer(deps: HttpDeps): Server {
  return createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://stub');
      const path = url.pathname.replace(/\/+$/, '') || '/';
      try {
        if (req.method === 'GET' && path === '/health') return json(res, 200, { status: 'ok' });
        if (req.method === 'GET' && path === '/') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(renderPage(deps.store, deps.chaos, deps.supportAddress, url.searchParams.get('sent')));
          return;
        }
        if (req.method === 'GET' && path === '/api/messages') {
          return json(res, 200, deps.store.listOutgoing({ to: url.searchParams.get('to') ?? undefined, subject: url.searchParams.get('subject') ?? undefined }));
        }
        const one = /^\/api\/messages\/(\d+)$/.exec(path);
        if (req.method === 'GET' && one) {
          const m = deps.store.getOutgoing(Number(one[1]));
          return m ? json(res, 200, m) : json(res, 404, { error: 'not found' });
        }
        if (req.method === 'DELETE' && path === '/api/messages') {
          deps.store.clear();
          deps.chaos.reset();
          return json(res, 200, { ok: true });
        }
        if (req.method === 'GET' && path === '/api/inbound') return json(res, 200, deps.store.listInbound());
        if (req.method === 'POST' && path === '/api/inbound') {
          const body = (await readJson(req)) as Record<string, unknown>;
          const from = str(body.from);
          const subject = str(body.subject);
          const text = typeof body.text === 'string' ? body.text : '';
          if (!from || !subject || !text) return json(res, 400, { error: 'from, subject and text are required' });
          const entry = await sendInbound(deps, {
            from,
            fromName: str(body.fromName),
            to: str(body.to),
            subject,
            text,
            inReplyTo: str(body.inReplyTo),
            references: Array.isArray(body.references) ? body.references.filter((r): r is string => typeof r === 'string') : undefined,
            messageId: str(body.messageId),
            headers: typeof body.headers === 'object' && body.headers ? (body.headers as Record<string, string>) : undefined,
            attachments: Array.isArray(body.attachments) ? (body.attachments as ComposeInput['attachments']) : undefined,
          });
          if ((req.headers['content-type'] ?? '').includes('form-urlencoded')) {
            res.writeHead(303, { location: `/?sent=${encodeURIComponent(entry.messageId)}` }).end();
            return;
          }
          return json(res, 201, entry);
        }
        if (path === '/api/chaos') {
          if (req.method === 'POST') {
            const body = (await readJson(req)) as { enabled?: unknown };
            deps.chaos.reset(body.enabled === true || body.enabled === 'true' || body.enabled === 'on');
          }
          return json(res, 200, deps.chaos.state());
        }
        json(res, 404, { error: 'not found' });
      } catch (err) {
        const status = (err as { status?: number }).status ?? 400;
        json(res, status, { error: err instanceof Error ? err.message : String(err) });
      }
    })();
  });
}
