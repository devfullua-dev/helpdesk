import { expect, test } from '@playwright/test';
import { assigneeOf, createFormTicket, runId, staffApi, staffPage } from './helpers';

/**
 * Two people on one ticket: each sees the other in the presence bar (and when they type);
 * the one who sends second is shown the colleague's reply and has to confirm.
 */
test('two agents see each other and the second reply needs confirmation', async ({ browser }) => {
  const id = runId();
  const ticket = await createFormTicket({ email: `e2e-two-${id}@example.com`, subject: `Рахунок не приходить e2e${id}`, body: 'Не отримую рахунок на пошту вже другий місяць.' });
  const admin = await staffApi('admin@helpdesk.local');
  const agent = await assigneeOf(admin, ticket.id);

  const a = await staffPage(browser, agent.email);
  const b = await staffPage(browser, 'lead2@helpdesk.local'); // lead of the same (billing) team
  await a.goto(`/tickets/${ticket.id}`);
  await b.goto(`/tickets/${ticket.id}`);

  // presence both ways
  await expect(a.getByTestId('presence')).toContainText('Керівник', { timeout: 15_000 });
  await expect(b.getByTestId('presence')).toContainText(agent.name);

  // B starts writing — A sees it
  const bText = `Рахунок перевідправили вручну. (${id})`;
  await b.getByLabel('Текст відповіді клієнту').fill(bText);
  await expect(a.getByTestId('presence')).toContainText('пише відповідь', { timeout: 15_000 });

  // A sends first
  const aText = `Перевіряємо налаштування розсилки. (${id})`;
  await a.getByLabel('Текст відповіді клієнту').fill(aText);
  await a.getByRole('button', { name: 'Надіслати клієнту' }).click();
  await expect(a.getByText(aText)).toBeVisible();
  await expect(b.getByText(aText)).toBeVisible({ timeout: 10_000 }); // live on B's screen too

  // B sends: warned about A's reply, confirms
  await b.getByRole('button', { name: 'Надіслати клієнту' }).click();
  const dialog = b.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(aText);
  await dialog.getByRole('button', { name: 'Усе одно надіслати' }).click();
  await expect(dialog).toBeHidden();
  await expect(b.locator('article[data-kind="reply"]').filter({ hasText: bText })).toBeVisible();
  await expect(a.getByText(bText)).toBeVisible({ timeout: 10_000 });
  await admin.dispose();
});
