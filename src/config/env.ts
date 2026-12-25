import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().min(1).default('0.0.0.0'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  JWT_SECRET: z.string().min(16),
  JWT_EXPIRES_IN: z.string().min(1).default('24h'),
  ENABLE_EVAL_HOOKS: z
    .string()
    .optional()
    .transform((val) => val === 'true' || val === '1'),
  ENABLE_EMBEDDED_WORKER: z
    .string()
    .optional()
    .transform((val) => val === 'true' || val === '1'),
  AUTO_MIGRATE: z
    .string()
    .optional()
    .transform((val) => val === 'true' || val === '1'),
  PAYMENT_WEBHOOK_SECRET: z.string().min(1),
  PAYMENT_WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),
  DISPATCH_RADIUS_KM: z.coerce.number().positive().default(5),
  OFFER_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(30),
  RIDER_OFFLINE_SECONDS: z.coerce.number().int().positive().default(60),
  PG_POOL_MAX: z.coerce.number().int().positive().default(35),
  DISPATCH_CONCURRENCY: z.coerce.number().int().positive().default(64),
  DISPATCH_SWEEP_MS: z.coerce.number().int().positive().default(2000),
  RATE_LIMIT_ENABLED: z.string().optional(),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(3000),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60000),
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(8000),
  SEED_DEMO_USERS: z
    .string()
    .optional()
    .transform((val) => val === 'true' || val === '1'),
  DEMO_USER_PASSWORD: z.string().min(6).default('TomatoDemo!2026'),
  ADMIN_SEED_PASSWORD: z.preprocess(
    (val) => (typeof val === 'string' && val.trim() === '' ? undefined : val),
    z.string().min(8).optional(),
  ),
  GEMINI_API_KEY: z.string().optional().default(''),
  GEMINI_MODEL: z.string().optional().default('gemini-3.5-flash-lite'),
});

export type Env = Omit<z.infer<typeof envSchema>, 'RATE_LIMIT_ENABLED'> & {
  RATE_LIMIT_ENABLED: boolean;
};

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const formatted = parsed.error.flatten().fieldErrors;
    throw new Error(`Invalid environment configuration: ${JSON.stringify(formatted)}`);
  }
  const rateLimitEnabled =
    parsed.data.RATE_LIMIT_ENABLED !== undefined
      ? parsed.data.RATE_LIMIT_ENABLED === 'true' || parsed.data.RATE_LIMIT_ENABLED === '1'
      : parsed.data.NODE_ENV !== 'test';

  return {
    ...parsed.data,
    RATE_LIMIT_ENABLED: rateLimitEnabled,
  };
}
