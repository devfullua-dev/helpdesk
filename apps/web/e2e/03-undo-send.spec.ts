import { expect, test } from '@playwright/test';
import { assigneeOf, createFormTicket, listMail, runId, staffApi, staffPage, waitForMail } from './helpers';

/** A reply can be taken back within 10 seconds; it never reaches the customer. */
test('undo send keeps the reply from going out', async ({ browser }) => {
  const id = runId();
  const customer = `e2e-undo-${id}@example.com`;
  const ticket = await createFormTicket({ email: customer, subject: `Оплата не проходить e2e${id}`, body: 'Картка відхиляється при оплаті.' });
  const admin = await staffApi('admin@helpdesk.local');
  const agent = await assigneeOf(admin, ticket.id);
  await waitForMail(customer, (m) => m.text.includes('/t/')); // acknowledgement

  const page = await staffPage(browser, agent.email);
  await page.goto(`/tickets/${ticket.id}`);
  const wrong = `Це повідомлення не для вас. (${id})`;
  await page.getByLabel('Текст відповіді клієнту').fill(wrong);
  await page.getByRole('button', { name: 'Надіслати клієнту' }).click();

  const msg = page.locator('article[data-kind="reply"]').filter({ hasText: wrong });
  await expect(msg.getByText('відправка через')).toBeVisible();
  await msg.getByRole('button', { name: 'Скасувати' }).click();
  await expect(msg.getByText('скасовано')).toBeVisible();

  // a correct one goes out afterwards
  const right = `Перевірте, будь ласка, ліміт на картці. (${id})`;
  await page.getByLabel('Текст відповіді клієнту').fill(right);
  await page.getByRole('button', { name: 'Надіслати клієнту' }).click();
  await waitForMail(customer, (m) => m.text.includes(right));

  // well past the undo window: the cancelled one never left
  await page.waitForTimeout(3_000);
  expect((await listMail(customer)).some((m) => m.text.includes(wrong))).toBe(false);
  await page.reload();
  await expect(page.locator('article[data-kind="reply"]').filter({ hasText: wrong }).getByText('скасовано')).toBeVisible();
  await admin.dispose();
});
