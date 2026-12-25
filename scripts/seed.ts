import { loadEnv } from '../src/config/env.js';
import { createDbPool } from '../src/shared/db/pool.js';
import { seedDemoUsers } from '../src/modules/auth/auth.service.js';

async function main(): Promise<void> {
  const env = loadEnv();
  const pool = createDbPool(env.DATABASE_URL);
  try {
    await seedDemoUsers(pool, env);
    const seeded = ['customer@tomato.local', 'restaurant@tomato.local', 'rider@tomato.local'];
    if (env.ADMIN_SEED_PASSWORD) {
      seeded.unshift('admin@tomato.local');
    }
    console.log(`Seeded demo accounts: ${seeded.join(', ')}`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});
