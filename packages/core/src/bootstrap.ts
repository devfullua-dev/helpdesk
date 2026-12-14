/**
 * One-shot container entrypoint (`migrate` service): applies migrations and the idempotent seed,
 * then exits so api/worker start only on a ready database. Migrations and seed arrive in stage 3.
 */
import { loadEnv } from './config';

async function main(): Promise<void> {
  loadEnv();
  console.log('[bootstrap] no migrations yet');
}

main().catch((err: unknown) => {
  console.error('[bootstrap] failed', err);
  process.exit(1);
});
