import { loadEnv } from '../src/config/env.js';
import { runDatabaseMigrations } from '../src/shared/db/migrate.js';

async function main(): Promise<void> {
  const env = loadEnv();
  await runDatabaseMigrations(env.DATABASE_URL);
  console.log('Migrations complete.');
}

main().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
