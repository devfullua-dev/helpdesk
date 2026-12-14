/**
 * Mail stub: SMTP sink for outgoing mail, a page that lists it, an HTTP API that injects incoming mail
 * into the helpdesk, and a chaos mode. Only the HTTP shell exists yet; SMTP and chaos arrive in stage 4.
 */
import { createServer } from 'node:http';

const port = Number(process.env.MAILSTUB_HTTP_PORT ?? 8025);

createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok' }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<h1>Mail stub</h1><p>No messages yet.</p>');
}).listen(port, '0.0.0.0', () => console.log(`[mailstub] http on ${port}`));
