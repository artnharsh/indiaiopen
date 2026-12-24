import { loadEnv } from '../src/config/env.js';
import { createDbPool } from '../src/shared/db/pool.js';
import { seedDemoUsers } from '../src/modules/auth/auth.service.js';

async function main(): Promise<void> {
  const env = loadEnv();
  const pool = createDbPool(env.DATABASE_URL);
  try {
    await seedDemoUsers(pool, env);
    console.log(
      'Seeded demo accounts: admin@tomato.local, customer@tomato.local, restaurant@tomato.local, rider@tomato.local',
    );
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});
