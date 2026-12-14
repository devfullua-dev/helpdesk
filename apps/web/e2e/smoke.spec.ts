import { expect, test } from '@playwright/test';

test('stack is up: web and api behind nginx', async ({ page, request }) => {
  const health = await request.get('/api/health');
  expect(health.ok()).toBe(true);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Helpdesk' })).toBeVisible();
});
