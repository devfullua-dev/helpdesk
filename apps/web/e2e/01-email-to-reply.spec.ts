import { expect, test } from '@playwright/test';
import { assigneeOf, customerPage, findTicketBySubject, linkIn, runId, sendInbound, staffApi, staffPage, waitForMail } from './helpers';

/**
 * Customer e-mail → ticket → auto-assigned → lead sees it live → agent replies → the customer gets
 * the reply by mail → the customer answers on the ticket page → the agent sees it live.
 */
test('e-mail becomes a ticket, the reply reaches the customer and the answer comes back live', async ({ browser }) => {
  const id = runId();
  const customer = `e2e-mail-${id}@example.com`;
  const subject = `Подвійне списання e2e${id}`;

  // lead of the billing team watches the team queue
  const lead = await staffPage(browser, 'lead2@helpdesk.local');
  await lead.goto('/queue?scope=team');
  await expect(lead.getByRole('table')).toBeVisible();

  await sendInbound({ from: customer, to: 'billing@support.local', subject, text: 'Добрий день! З картки двічі списали оплату за березень.' });

  // appears in the lead's queue without a reload
  await expect(lead.getByText(subject)).toBeVisible({ timeout: 20_000 });

  const admin = await staffApi('admin@helpdesk.local');
  const ticketId = await findTicketBySubject(admin, `e2e${id}`);
  const agent = await assigneeOf(admin, ticketId);
  expect(agent.teamIds.length).toBeGreaterThan(0);

  // acknowledgement with the ticket link goes to the customer
  const ack = await waitForMail(customer, (m) => m.text.includes('/t/'));

  // the assignee answers
  const agentPage = await staffPage(browser, agent.email);
  await agentPage.goto(`/tickets/${ticketId}`);
  await expect(agentPage.getByRole('heading', { name: subject })).toBeVisible();
  const reply = `Перевірили — друге списання повернемо протягом 3 днів. (${id})`;
  await agentPage.getByLabel('Текст відповіді клієнту').fill(reply);
  await agentPage.getByRole('button', { name: 'Надіслати клієнту' }).click();
  await expect(agentPage.getByText('відправка через')).toBeVisible();
  await expect(agentPage.getByText('✓ надіслано')).toBeVisible({ timeout: 30_000 });

  // the customer gets it by mail, threaded to the ticket
  const mail = await waitForMail(customer, (m) => m.text.includes(reply));
  expect(mail.subject).toContain('HD-');

  // and answers from the link in the mail
  const portal = await customerPage(browser, linkIn(ack.text, '/t/'));
  await expect(portal.getByText(reply)).toBeVisible();
  const answer = `Дякую, чекаю. (${id})`;
  await portal.getByLabel('Ваша відповідь').fill(answer);
  await portal.getByRole('button', { name: 'Надіслати' }).click();
  await expect(portal.getByText(answer)).toBeVisible();

  // the agent sees the answer appear without reloading
  await expect(agentPage.getByText(answer)).toBeVisible({ timeout: 10_000 });
  await admin.dispose();
});
