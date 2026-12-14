import { expect, test } from '@playwright/test';
import { assigneeOf, createFormTicket, customerPage, json, linkIn, runId, staffApi, staffPage, ticketDetail, waitForMail } from './helpers';

interface Report {
  byAgent: { agentId: number; ratings: number; ratingAvg: number | null }[];
}

/**
 * Resolved → 3 days without an answer (test clock) → closed automatically → survey mail →
 * the customer rates → the rating is in the report. Moves the shared clock: runs last.
 */
test('resolved ticket closes after 3 days, survey rating shows in the report', async ({ browser }) => {
  const id = runId();
  const customer = `e2e-survey-${id}@example.com`;
  const ticket = await createFormTicket({ email: customer, subject: `Оплата: повернення e2e${id}`, body: 'Прошу повернути оплату за скасоване замовлення.' });
  const admin = await staffApi('admin@helpdesk.local');
  const agent = await assigneeOf(admin, ticket.id);

  // report day = the ticket's creation day on the application clock (UTC)
  const clock = await json<{ now: string }>(await admin.get('/api/test/clock'));
  const day = clock.now.slice(0, 10);
  const ratingsFor = async () => {
    const r = await json<Report>(await admin.get(`/api/reports?from=${day}&to=${day}&agentId=${agent.id}`));
    return r.byAgent.find((x) => x.agentId === agent.id)?.ratings ?? 0;
  };
  const before = await ratingsFor();

  // the agent answers and resolves in one go
  const page = await staffPage(browser, agent.email);
  await page.goto(`/tickets/${ticket.id}`);
  await page.getByLabel('Текст відповіді клієнту').fill(`Повернення оформлено. (${id})`);
  await page.getByLabel('Статус після відправки').selectOption('resolved');
  await page.getByRole('button', { name: 'Надіслати клієнту' }).click();
  await expect.poll(async () => (await ticketDetail(admin, ticket.id)).status, { timeout: 30_000 }).toBe('resolved');

  // three days pass without a word from the customer
  await json(await admin.post('/api/test/clock', { data: { advanceMs: 72 * 3_600_000 + 60_000 } }));
  await expect.poll(async () => (await ticketDetail(admin, ticket.id)).status, { timeout: 45_000, intervals: [1_000] }).toBe('closed');

  // survey arrives and the customer rates
  const mail = await waitForMail(customer, (m) => m.text.includes('/survey/'));
  const survey = await customerPage(browser, linkIn(mail.text, '/survey/'));
  await survey.getByRole('radio', { name: '5 з 5' }).click();
  await survey.getByLabel('Коментар (необов’язково)').fill('Швидко і ввічливо');
  await survey.getByRole('button', { name: 'Надіслати оцінку' }).click();
  await expect(survey.getByText('Оцінку збережено')).toBeVisible();

  // the rating is counted in the report — API and the lead's report page
  await expect.poll(ratingsFor).toBe(before + 1);
  const lead = await staffPage(browser, 'lead2@helpdesk.local');
  await lead.goto(`/reports?from=${day}&to=${day}&agentId=${agent.id}`);
  const row = lead.getByRole('row').filter({ hasText: agent.name });
  await expect(row).toBeVisible();
  await expect(row).toContainText(`(${before + 1})`);
  await admin.dispose();
});
