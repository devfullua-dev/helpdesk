# Helpdesk

Служба підтримки клієнтів (тестове завдання 16, ТЗ — [`docs/test-assignment.md`](docs/test-assignment.md)).

> README наповнюється по етапах; повна версія (SLA, призначення, пошта, фонові задачі, події, статуси, індекси, рішення) — на фінальному етапі.

## Запуск

```bash
cp .env.example .env && docker compose up --build
```

- Застосунок, `/api`, `/socket.io`: http://localhost:8090
- Swagger: http://localhost:8090/docs
- Поштова заглушка: http://localhost:8026

## Розробка

```bash
pnpm install
pnpm build:server && pnpm typecheck && pnpm lint && pnpm test:unit
pnpm openapi:check
```
