#!/usr/bin/env node
/**
 * Response times of the hot endpoints on the full seed, through nginx (both api copies).
 *   node scripts/perf.mjs [baseUrl=http://localhost:8090] [rounds=20]
 * Targets from the assignment: search < 300 ms, queue < 200 ms, 90-day report < 1 s.
 */
const base = process.argv[2] ?? 'http://localhost:8090';
const rounds = Number(process.argv[3] ?? 20);

async function login(email) {
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'password123' }),
  });
  if (!res.ok) throw new Error(`login ${email}: ${res.status}`);
  return res.headers.get('set-cookie').split(';')[0];
}

async function time(cookie, path) {
  const t = performance.now();
  const res = await fetch(`${base}${path}`, { headers: { cookie } });
  await res.arrayBuffer();
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return performance.now() - t;
}

const pct = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};

const agent = await login('agent01@helpdesk.local');
const lead = await login('lead1@helpdesk.local');
const admin = await login('admin@helpdesk.local');
const today = new Date();
const from = new Date(today.getTime() - 89 * 86_400_000).toISOString().slice(0, 10);
const to = today.toISOString().slice(0, 10);

const cases = [
  ['queue: mine (agent)', 200, agent, () => '/api/tickets/queue?scope=mine'],
  ['queue: team (agent)', 200, agent, () => '/api/tickets/queue?scope=team'],
  ['queue: unassigned (lead)', 200, lead, () => '/api/tickets/queue?scope=unassigned'],
  ['search: ticket number', 300, admin, (i) => `/api/tickets/search?q=HD-${String(1000 + i * 7919).padStart(6, '0')}`],
  ['search: customer e-mail', 300, admin, (i) => `/api/tickets/search?q=customer${100 + i * 997}@example.com`],
  ['search: common word', 300, admin, (i) => `/api/tickets/search?q=${['оплата', 'рахунок', 'платность', 'invoice', 'webhook'][i % 5]}`],
  ['search: two words', 300, admin, (i) => `/api/tickets/search?q=${encodeURIComponent(['помилка оплата', 'hasło konto', 'export error', 'рахунок картка', 'webhook api'][i % 5])}`],
  ['search: rare word', 300, admin, (i) => `/api/tickets/search?q=${['зворотний', 'reklamacja', 'refund', 'ліміт', 'timeout'][i % 5]}`],
  ['dashboard (lead)', 1000, lead, () => '/api/dashboard'],
  ['report: 90 days, all teams', 1000, admin, () => `/api/reports?from=${from}&to=${to}`],
  ['report: 90 days, one team', 1000, lead, () => `/api/reports?from=${from}&to=${to}&teamId=1`],
];

let failed = false;
console.log(`${base}, ${rounds} rounds (+2 warm-up)\n`);
console.log('case'.padEnd(30), 'p50'.padStart(8), 'p95'.padStart(8), 'max'.padStart(8), 'target'.padStart(8));
for (const [name, target, cookie, path] of cases) {
  for (let i = 0; i < 2; i++) await time(cookie, path(i + 100));
  const xs = [];
  for (let i = 0; i < rounds; i++) xs.push(await time(cookie, path(i)));
  const p95 = pct(xs, 95);
  const ok = p95 < target;
  failed ||= !ok;
  const f = (x) => `${Math.round(x)} ms`.padStart(8);
  console.log(name.padEnd(30), f(pct(xs, 50)), f(p95), f(Math.max(...xs)), `${target} ms`.padStart(8), ok ? 'ok' : 'SLOW');
}
process.exit(failed ? 1 : 0);
