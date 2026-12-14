import { Chaos } from './chaos';
import { MailStore } from './store';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Server-rendered page: outgoing mail with all headers, a form to send inbound mail, the inbound log. */
export function renderPage(store: MailStore, chaos: Chaos, supportAddress: string, sent: string | null): string {
  const out = store.listOutgoing().slice(0, 200);
  const inbound = store.listInbound().slice(0, 50);
  const rows = out
    .map((m) => {
      const headers = Object.entries(m.headers).map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join('');
      const reply = new URLSearchParams({ from: m.to[0] ?? '', subject: m.subject.startsWith('Re:') ? m.subject : `Re: ${m.subject}`, inReplyTo: m.messageId });
      return `<details class="mail${m.deliveries > 1 ? ' dup' : ''}">
  <summary><span class="when">${esc(m.receivedAt.slice(11, 19))}</span> <b>${esc(m.to.join(', '))}</b> — ${esc(m.subject)}
  ${m.deliveries > 1 ? `<span class="badge">доставлено ${m.deliveries}×</span>` : ''}</summary>
  <table class="headers">${headers}</table>
  <pre>${esc(m.text)}</pre>
  <a class="btn" href="/?${esc(reply.toString())}#compose">Відповісти від клієнта</a>
</details>`;
    })
    .join('\n');
  const log = inbound
    .map((e) => `<tr><td>${esc(e.sentAt.slice(11, 19))}</td><td>${e.kind}</td><td>${esc(e.from)}</td><td>${esc(e.subject)}</td><td>${e.copies}×</td><td>${esc(e.results.map((r) => r.status).join(', '))}</td></tr>`)
    .join('');
  return `<!doctype html>
<html lang="uk"><head><meta charset="utf-8"><title>Mail stub</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  body{font:14px/1.45 system-ui,sans-serif;margin:0;background:#f6f7f9;color:#1d2430}
  header{background:#1d2430;color:#fff;padding:12px 20px;display:flex;gap:16px;align-items:center}
  header h1{font-size:16px;margin:0} .chaos{padding:2px 8px;border-radius:10px;background:${chaos.enabled ? '#c2410c' : '#475569'}}
  main{display:grid;grid-template-columns:minmax(0,2fr) minmax(320px,1fr);gap:20px;padding:20px}
  details.mail{background:#fff;border:1px solid #dde1e7;border-radius:6px;margin-bottom:8px;padding:8px 12px}
  details.dup{border-color:#dc2626} .badge{background:#dc2626;color:#fff;border-radius:8px;padding:0 6px;font-size:12px}
  summary{cursor:pointer} .when{color:#64748b;font-variant-numeric:tabular-nums}
  table.headers{font-size:12px;border-collapse:collapse;margin:8px 0} .headers th{text-align:left;color:#64748b;padding-right:12px;vertical-align:top}
  pre{white-space:pre-wrap;background:#f1f5f9;padding:8px;border-radius:4px}
  form{background:#fff;border:1px solid #dde1e7;border-radius:6px;padding:12px;display:grid;gap:8px}
  label{display:grid;gap:2px;font-size:12px;color:#475569} input,textarea{font:inherit;padding:6px;border:1px solid #cbd5e1;border-radius:4px}
  .btn,button{display:inline-block;background:#2563eb;color:#fff;border:0;border-radius:4px;padding:6px 12px;text-decoration:none;cursor:pointer}
  .log{font-size:12px;border-collapse:collapse;width:100%} .log td{border-top:1px solid #e2e8f0;padding:2px 4px}
  .ok{background:#dcfce7;padding:6px 10px;border-radius:4px}
</style></head>
<body>
<header><h1>Поштова заглушка</h1><span class="chaos">хаос: ${chaos.enabled ? 'увімкнено' : 'вимкнено'}</span>
<span>вихідних: ${store.listOutgoing().length}</span><a style="color:#93c5fd;margin-left:auto" href="/">оновити</a></header>
<main>
<section><h2>Вихідні листи</h2>${rows || '<p>Листів ще немає.</p>'}</section>
<aside>
<h2 id="compose">Вхідний лист у helpdesk</h2>
${sent ? `<p class="ok">Надіслано: ${esc(sent)}</p>` : ''}
<form method="post" action="/api/inbound">
  <label>Від <input name="from" type="email" required value="" id="f-from"></label>
  <label>Ім'я <input name="fromName"></label>
  <label>Кому <input name="to" type="email" value="${esc(supportAddress)}"></label>
  <label>Тема <input name="subject" required id="f-subject"></label>
  <label>In-Reply-To <input name="inReplyTo" id="f-irt"></label>
  <label>Текст <textarea name="text" rows="6" required></textarea></label>
  <button type="submit">Надіслати</button>
</form>
<h2>Журнал вхідних</h2>
<table class="log"><tr><th>час</th><th>тип</th><th>від</th><th>тема</th><th>копій</th><th>відповідь</th></tr>${log}</table>
</aside>
</main>
<script>
  const q = new URLSearchParams(location.search);
  for (const [k, id] of [['from','f-from'],['subject','f-subject'],['inReplyTo','f-irt']]) if (q.get(k)) document.getElementById(id).value = q.get(k);
</script>
</body></html>`;
}
