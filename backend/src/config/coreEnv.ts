import 'dotenv/config';
import { z } from 'zod';

// The variables every process needs: the API (env.ts) and the billing worker (worker.ts,
// piece 23). Split out so the worker validates, and so needs, only these three. It never
// sees the JWT secret or the CORS settings it doesn't use. prisma.ts and redis.ts read
// from here, so anything that only touches the database and Redis loads only this file.

export const coreEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
});

// A generic function: `S extends z.ZodType` says "any Zod schema", and the return type
// z.infer<S> is the type that particular schema produces. So loadEnv(coreEnvSchema) returns
// a CoreEnv and loadEnv(envSchema) returns the full Env, from one function.
export function loadEnv<S extends z.ZodType>(schema: S): z.infer<S> {
  const result = schema.safeParse(process.env);
  if (!result.success) {
    console.error('Invalid environment variables:');
    console.error(z.prettifyError(result.error));
    process.exit(1);
  }
  return result.data;
}

export type CoreEnv = z.infer<typeof coreEnvSchema>;

export const coreEnv = loadEnv(coreEnvSchema);
