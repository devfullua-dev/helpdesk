import { defineConfig } from 'vitest/config';

const TEST_DB = process.env.WORKER_TEST_DATABASE_URL ?? 'postgresql://helpdesk:helpdesk@localhost:25433/helpdesk_worker_it';
const TEST_REDIS = process.env.WORKER_TEST_REDIS_URL ?? 'redis://localhost:26380/2';

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['src/**/*.test.ts'] } },
      {
        test: {
          name: 'integration',
          include: ['test/**/*.it.test.ts'],
          globalSetup: ['test/global-setup.ts'],
          fileParallelism: false,
          pool: 'forks',
          poolOptions: { forks: { singleFork: true } },
          testTimeout: 240_000,
          hookTimeout: 120_000,
          env: {
            DATABASE_URL: TEST_DB,
            REDIS_URL: TEST_REDIS,
            SUPPORT_DOMAIN: 'support.local',
            JOB_ATTEMPTS: '3',
            JOB_BACKOFF_MS: '50',
          },
        },
      },
    ],
  },
});
