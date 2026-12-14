import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { registeredComponents } from './http/openapi';
import { requestIdMiddleware } from './http/request-id';
import { RedisIoAdapter } from './infra/redis-io.adapter';

export async function createApp(opts: { realtime?: boolean } = {}): Promise<INestApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: ['error', 'warn', 'log'], bodyParser: false });
  app.set('trust proxy', true);
  app.useBodyParser('json', { limit: '15mb' });
  app.useBodyParser('urlencoded', { extended: false, limit: '1mb' });
  app.use(requestIdMiddleware);
  app.setGlobalPrefix('api');
  app.enableShutdownHooks();
  if (opts.realtime !== false) app.useWebSocketAdapter(new RedisIoAdapter(app));
  return app;
}

export function buildOpenApi(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('Helpdesk API')
    .setDescription(
      'Errors always come as `{ error: { code, message, details? }, requestId }` (ErrorEnvelope). ' +
        'Staff authenticate with the session cookie `hd_session` (or `Authorization: Bearer`); customers use the token from the e-mail link.',
    )
    .setVersion('1.0.0')
    .addCookieAuth('hd_session')
    .addBearerAuth()
    .build();
  const doc = SwaggerModule.createDocument(app, config, { operationIdFactory: (_c, method) => method });
  doc.components = { ...doc.components, schemas: { ...(doc.components?.schemas ?? {}), ...(registeredComponents() as Record<string, object>) } };
  return doc;
}
