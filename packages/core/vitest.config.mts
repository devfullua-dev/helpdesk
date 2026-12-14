import { defineConfig } from 'vitest/config';

const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgresql://helpdesk:helpdesk@localhost:25433/helpdesk_it';

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['src/**/*.test.ts'] } },
      {
        test: {
          name: 'integration',
          include: ['test/**/*.it.test.ts'],
          globalSetup: ['test/global-setup.ts'],
          // one database shared by all files: run them one after another
          fileParallelism: false,
          pool: 'forks',
          poolOptions: { forks: { singleFork: true } },
          testTimeout: 180_000,
          hookTimeout: 180_000,
          env: { DATABASE_URL: TEST_DB, TEST_DATABASE_URL: TEST_DB, SUPPORT_DOMAIN: 'support.local' },
        },
      },
    ],
  },
});
