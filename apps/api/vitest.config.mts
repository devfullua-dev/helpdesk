import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

const TEST_DB = process.env.API_TEST_DATABASE_URL ?? 'postgresql://helpdesk:helpdesk@localhost:25433/helpdesk_api_it';
const TEST_REDIS = process.env.TEST_REDIS_URL ?? 'redis://localhost:26380/1';

export default defineConfig({
  // decorators metadata for Nest
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    projects: [
      { extends: true, test: { name: 'unit', include: ['src/**/*.test.ts'] } },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['test/**/*.it.test.ts'],
          globalSetup: ['test/global-setup.ts'],
          fileParallelism: false,
          pool: 'forks',
          poolOptions: { forks: { singleFork: true } },
          testTimeout: 60_000,
          hookTimeout: 60_000,
          env: {
            DATABASE_URL: TEST_DB,
            TEST_DATABASE_URL: TEST_DB,
            REDIS_URL: TEST_REDIS,
            INBOUND_SECRET: 'test-secret',
            TEST_CLOCK: '1',
            SUPPORT_DOMAIN: 'support.local',
            PUBLIC_URL: 'http://localhost:8090',
            PRESENCE_TTL_MS: '3000',
          },
        },
      },
    ],
  },
});
