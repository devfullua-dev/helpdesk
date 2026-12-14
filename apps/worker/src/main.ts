import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker.module';

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(WorkerModule, { logger: ['error', 'warn', 'log'] });
  app.enableShutdownHooks();
  // keeps the process alive until BullMQ workers and the sweeper hold the event loop (stage 6)
  const keepAlive = setInterval(() => undefined, 60_000);
  const stop = async (): Promise<void> => {
    clearInterval(keepAlive);
    await app.close();
    process.exit(0);
  };
  process.once('SIGTERM', () => void stop());
  process.once('SIGINT', () => void stop());
  console.log(`[worker] ${process.env.INSTANCE_ID ?? process.pid} started`);
}

main().catch((err: unknown) => {
  console.error('[worker] failed to start', err);
  process.exit(1);
});
