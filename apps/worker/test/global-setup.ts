import coreSetup from '../../../packages/core/test/global-setup';

export default async function setup(): Promise<void> {
  process.env.TEST_DATABASE_URL = process.env.WORKER_TEST_DATABASE_URL ?? 'postgresql://helpdesk:helpdesk@localhost:25433/helpdesk_worker_it';
  await coreSetup();
}
