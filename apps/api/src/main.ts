import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { buildModule } from './app.module';

export async function createApp(config?: Parameters<typeof buildModule>[0]) {
  const app = await NestFactory.create(buildModule(config), { logger: ['error', 'warn'] });
  app.setGlobalPrefix('api/v1');
  app.enableCors({ origin: (process.env.CORS_ORIGINS ?? 'http://localhost:3000').split(','), credentials: false });
  const express = app.getHttpAdapter().getInstance();
  express.disable('x-powered-by');
  express.set('trust proxy', 'loopback');
  return app;
}

if (require.main === module) {
  createApp().then((app) => app.listen(Number(process.env.PORT ?? 4000))).then(() => console.log(`City Bazar OS API on :${process.env.PORT ?? 4000}`));
}
