/**
 * Mail stub: SMTP sink for outgoing mail (port SMTP_PORT, default 2525), a page listing it with all
 * headers, an HTTP API that injects inbound mail into the helpdesk, and a chaos mode.
 */
import { Chaos } from './chaos';
import { autoResponse } from './inbound';
import { createHttpServer, sendInbound, HttpDeps } from './http';
import { createSmtpServer } from './smtp';
import { MailStore } from './store';

const httpPort = Number(process.env.MAILSTUB_HTTP_PORT ?? 8025);
const smtpPort = Number(process.env.SMTP_PORT ?? 2525);
const supportDomain = process.env.SUPPORT_DOMAIN ?? 'support.local';
const supportAddress = process.env.SUPPORT_ADDRESS ?? `support@${supportDomain}`;
const urls = (process.env.HELPDESK_INBOUND_URLS ?? process.env.HELPDESK_INBOUND_URL ?? 'http://localhost:8090/api/inbound/email')
  .split(',')
  .map((u) => u.trim())
  .filter(Boolean);

const store = new MailStore();
const chaos = new Chaos(process.env.MAIL_CHAOS === '1' || process.env.MAIL_CHAOS === 'true');
const deps: HttpDeps = { store, chaos, inboundUrls: urls, inboundSecret: process.env.INBOUND_SECRET ?? 'change-me', supportAddress };

const smtp = createSmtpServer(store, chaos, (mail) => {
  // only mail to customers gets auto-replies/bounces (not escalations to staff)
  if (mail.to.every((t) => t.endsWith(`@${supportDomain}`) || t.endsWith('@helpdesk.local'))) return;
  const kind = chaos.nextAutoResponse();
  if (!kind) return;
  setTimeout(() => void sendInbound(deps, autoResponse(kind, mail, supportAddress), kind), 300);
});
smtp.listen(smtpPort, '0.0.0.0', () => console.log(`[mailstub] smtp on ${smtpPort}`));
createHttpServer(deps).listen(httpPort, '0.0.0.0', () =>
  console.log(`[mailstub] http on ${httpPort}, inbound → ${urls.join(', ')}, chaos ${chaos.enabled ? 'on' : 'off'}`),
);
