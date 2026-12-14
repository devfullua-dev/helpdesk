import { defineConfig } from 'vitest/config';

// e2e/ is Playwright's; vitest runs only unit tests next to the source
export default defineConfig({ test: { include: ['src/**/*.test.{ts,tsx}'], passWithNoTests: true } });
