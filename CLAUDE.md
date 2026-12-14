# CLAUDE.md — Helpdesk (тестове завдання 16)

Служба підтримки: листи та форма → тікети → автопризначення агентам → SLA-таймери → відповіді листами.
ТЗ: `docs/test-assignment.md`. Монорепозиторій pnpm.

## ⛔ Git

- **Ніколи не виконувати `git push`**, `gh pr create` чи інші відправки на remote. Тільки локальні коміти.
- Коміти — за етапами роботи. Перед комітом: `pnpm typecheck && pnpm lint && pnpm test:unit`.
- Не комітити `.env`, `node_modules`, `.next`, `dist`, `coverage`, `playwright-report`, секрети.

## Архітектура

```
apps/api        NestJS: REST + OpenAPI (/docs) + Socket.IO (Redis-адаптер). 2 копії за nginx.
apps/worker     NestJS standalone: обробники BullMQ + sweeper по БД (наздоганяє пропущене після простою/FLUSHALL).
apps/web        Next.js 15 App Router, React 19, TanStack Query, RHF, Tailwind.
                API-клієнт генерується з OpenAPI: src/api/openapi.json → src/api/schema.d.ts.
apps/mailstub   Поштова заглушка: SMTP-приймач вихідних, сторінка листів, HTTP API вхідних, режим хаосу.
packages/shared Zod-схеми вводу, коди помилок, календар робочого часу, розрахунок SLA. Без node-залежностей.
packages/core   Prisma-схема, SQL-міграції, сід, доменні сервіси (призначення, SLA, злиття, пошта).
```

Джерело правди — Postgres. Redis — лише BullMQ, Socket.IO-адаптер, присутність.
Час — `app_now()` у Postgres (now() + тестовий зсув). Кожен таймер спершу — колонка/рядок у БД, потім BullMQ-задача
з детермінованим jobId; виконання — умовний `UPDATE … WHERE <ще не зроблено> RETURNING`.

## Команди

```bash
pnpm install
pnpm build                 # packages → apps
pnpm typecheck
pnpm lint
pnpm test:unit
pnpm infra:up              # тестові postgres:25433 + redis:26380 (tmpfs)
pnpm test:integration
pnpm e2e:up                # окремий стек для e2e: малий сид, http://localhost:8091, пошта :8027
pnpm test:e2e              # Playwright (4 сценарії, послідовно; рухає тестовий годинник)
pnpm e2e:down
pnpm perf                  # час відповіді черги, пошуку, звіту на повному сиді (:8090)
pnpm openapi               # openapi.json з api + типи клієнта web
pnpm openapi:check         # те саме + git diff --exit-code (CI)
cp .env.example .env && docker compose up --build
```

Порти на хості: nginx `8090` (web + `/api` + `/socket.io` + `/docs`), заглушка пошти `8026`,
postgres `25432`, redis `26379`.

## Правила проєкту

- TypeScript strict. Без `any`, `@ts-ignore`/`@ts-expect-error` — лише з обґрунтуванням.
- Типи відповідей API у web — тільки зі згенерованого `schema.d.ts`.
- Вхід валідується Zod-схемами з `@helpdesk/shared`.
- Помилки — `AppError(code, status, message, details?)`; формат `{ error: { code, message, details? }, requestId }`.
- Блокування та ліміти — сирим SQL у транзакції (`FOR UPDATE`, `pg_advisory_xact_lock`, умовні UPDATE, CHECK).
- Фонові задачі ідемпотентні за станом у БД; повтори безпечні.
- Тривалості правил — з env; тести їх підміняють.
