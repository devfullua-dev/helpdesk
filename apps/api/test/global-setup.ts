import coreSetup from '../../../packages/core/test/global-setup';

/** Same fresh-database setup as packages/core (drop, create, migrate deploy), on the api's own database. */
export default async function setup(): Promise<void> {
  // globalSetup runs in the main process, where the project's `env` is not applied yet
  process.env.TEST_DATABASE_URL = process.env.API_TEST_DATABASE_URL ?? 'postgresql://helpdesk:helpdesk@localhost:25433/helpdesk_api_it';
  await coreSetup();
}
