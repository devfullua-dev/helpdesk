/** Writes the OpenAPI document to the path given as the first argument (used by `pnpm openapi`). */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { buildOpenApi, createApp } from './app.factory';

async function main(): Promise<void> {
  const out = resolve(process.argv[2] ?? 'openapi.json');
  const app = await createApp({ realtime: false });
  await app.init();
  const doc = buildOpenApi(app);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(doc, null, 2)}\n`);
  await app.close();
  console.log(`[openapi] written ${out}`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
