/**
 * One-shot container entrypoint (`migrate` service): applies migrations, then the idempotent seed,
 * then exits — api and worker start only after it completed successfully.
 */
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { createPrisma } from './db';
import { loadEnv } from './config';
import { seed } from './seed/seed';

function migrate(): void {
  const cli = require.resolve('prisma/build/index.js');
  const schema = join(dirname(require.resolve('../package.json')), 'prisma', 'schema.prisma');
  const res = spawnSync(process.execPath, [cli, 'migrate', 'deploy', '--schema', schema], { stdio: 'inherit', env: process.env });
  if (res.status !== 0) throw new Error(`prisma migrate deploy exited with ${res.status}`);
}

async function main(): Promise<void> {
  loadEnv();
  console.log('[bootstrap] migrate');
  migrate();
  if (process.env.SEED_SCALE === 'none') return;
  const prisma = createPrisma();
  try {
    await seed(prisma);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => {
  console.error('[bootstrap] failed', err);
  process.exit(1);
});
