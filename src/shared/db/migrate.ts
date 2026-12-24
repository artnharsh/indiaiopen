import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createDbPool } from './pool.js';

const MIGRATION_LOCK_KEY = 88421001;

export async function runDatabaseMigrations(databaseUrl: string): Promise<void> {
  const pool = createDbPool(databaseUrl);
  const migrationsDir = resolve(process.cwd(), 'migrations');
  const lockClient = await pool.connect();

  try {
    await lockClient.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);

    await lockClient.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const files = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();

    for (const file of files) {
      const existing = await lockClient.query(
        'SELECT 1 FROM schema_migrations WHERE filename = $1',
        [file],
      );
      if (existing.rowCount && existing.rowCount > 0) {
        continue;
      }

      const sql = await readFile(join(migrationsDir, file), 'utf8');
      try {
        await lockClient.query('BEGIN');
        await lockClient.query(sql);
        await lockClient.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
        await lockClient.query('COMMIT');
        console.log(`Applied migration: ${file}`);
      } catch (err) {
        await lockClient.query('ROLLBACK');
        throw err;
      }
    }
  } finally {
    await lockClient.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]).catch(() => {});
    lockClient.release();
    await pool.end();
  }
}
