import { defineConfig, devices } from '@playwright/test';

/**
 * e2e runs against the isolated compose stack (`pnpm e2e:up`: small seed, nginx on :8091, mail stub on :8027).
 * Scenarios share one application clock and the last one moves it forward, so they run one after another.
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 120_000,
  expect: { timeout: 15_000 },
  workers: 1,
  fullyParallel: false,
  retries: process.env.CI ? 1 : 0,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: { baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:8091', trace: 'retain-on-failure', locale: 'uk-UA' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
