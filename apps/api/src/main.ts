import { SwaggerModule } from '@nestjs/swagger';
import { buildOpenApi, createApp } from './app.factory';

async function main(): Promise<void> {
  const app = await createApp();
  SwaggerModule.setup('docs', app, buildOpenApi(app), { jsonDocumentUrl: 'docs/openapi.json' });
  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port, '0.0.0.0');
  console.log(`[api] ${process.env.INSTANCE_ID ?? 'local'} listening on ${port}`);
}

main().catch((err: unknown) => {
  console.error('[api] failed to start', err);
  process.exit(1);
});
