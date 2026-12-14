import { z } from 'zod';

/** Process-wide configuration read from the environment (see .env.example). */
const EnvSchema = z.object({
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  INSTANCE_ID: z.string().default('local'),
});

export type CoreEnv = z.infer<typeof EnvSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): CoreEnv {
  return EnvSchema.parse(source);
}
