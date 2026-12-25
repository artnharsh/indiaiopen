import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { Env } from '../../config/env.js';
import { withTransaction } from '../../shared/db/pool.js';
import { AppError } from '../../shared/errors/app-error.js';
import { signActorToken, type Role } from '../../shared/auth/jwt.js';
import { hashPassword, verifyPassword } from '../../shared/auth/password.js';

export interface AuthUserSummary {
  id: string;
  role: Role;
  name: string;
  email: string;
}

export interface AuthSessionResult {
  token: string;
  user: AuthUserSummary;
}

export interface RegisterUserInput {
  email: string;
  password: string;
  name?: string;
  role: 'customer' | 'restaurant' | 'rider';
  lat?: number;
  lng?: number;
  capacity?: number;
}

export async function registerUser(
  pool: Pool,
  env: Env,
  input: RegisterUserInput,
): Promise<AuthSessionResult> {
  const email = input.email.trim().toLowerCase();
  const passwordHash = hashPassword(input.password);
  const id = randomUUID();
  const name = input.name?.trim() || `${input.role}-${email.split('@')[0]}`;

  try {
    await withTransaction(pool, async (client) => {
      await client.query(
        `INSERT INTO users (id, role, name, email, password_hash)
         VALUES ($1, $2, $3, $4, $5)`,
        [id, input.role, name, email, passwordHash],
      );

      if (input.role === 'restaurant') {
        await client.query(`INSERT INTO restaurants (id, lat, lng) VALUES ($1, $2, $3)`, [
          id,
          input.lat ?? 12.9716,
          input.lng ?? 77.5946,
        ]);
      }

      if (input.role === 'rider') {
        await client.query(`INSERT INTO riders (id, capacity) VALUES ($1, $2)`, [
          id,
          input.capacity ?? 2,
        ]);
      }
    });
  } catch (err) {
    const pgErr = err as { code?: string };
    if (pgErr.code === '23505') {
      throw new AppError(409, 'EMAIL_ALREADY_EXISTS', 'An account with this email already exists');
    }
    throw err;
  }

  return {
    token: signActorToken({ id, role: input.role }, env),
    user: { id, role: input.role, name, email },
  };
}

export async function loginUser(
  pool: Pool,
  env: Env,
  emailRaw: string,
  password: string,
): Promise<AuthSessionResult> {
  const email = emailRaw.trim().toLowerCase();
  const res = await pool.query<{
    id: string;
    role: Role;
    name: string;
    email: string;
    password_hash: string | null;
  }>(
    `SELECT id, role, name, email, password_hash
     FROM users
     WHERE email = $1`,
    [email],
  );

  const row = res.rows[0];
  if (!row || !row.password_hash || !verifyPassword(password, row.password_hash)) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }

  return {
    token: signActorToken({ id: row.id, role: row.role }, env),
    user: {
      id: row.id,
      role: row.role,
      name: row.name,
      email: row.email,
    },
  };
}

export async function getUserProfile(pool: Pool, userId: string): Promise<AuthUserSummary> {
  const res = await pool.query<{
    id: string;
    role: Role;
    name: string;
    email: string | null;
  }>(`SELECT id, role, name, email FROM users WHERE id = $1`, [userId]);

  const row = res.rows[0];
  if (!row) {
    throw new AppError(404, 'USER_NOT_FOUND', 'User not found');
  }

  return {
    id: row.id,
    role: row.role,
    name: row.name,
    email: row.email ?? '',
  };
}

export async function seedDemoUsers(pool: Pool, env: Env): Promise<void> {
  const demoPasswordHash = hashPassword(env.DEMO_USER_PASSWORD);
  const demoAccounts: Array<{
    email: string;
    role: 'customer' | 'restaurant' | 'rider';
    name: string;
  }> = [
    { email: 'customer@tomato.local', role: 'customer', name: 'Demo Customer' },
    { email: 'restaurant@tomato.local', role: 'restaurant', name: 'Demo Restaurant' },
    { email: 'rider@tomato.local', role: 'rider', name: 'Demo Rider' },
  ];

  await withTransaction(pool, async (client) => {
    for (const acc of demoAccounts) {
      const id = randomUUID();
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO users (id, role, name, email, password_hash)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (email) DO NOTHING
         RETURNING id`,
        [id, acc.role, acc.name, acc.email, demoPasswordHash],
      );

      if (inserted.rowCount && inserted.rows[0]) {
        const userId = inserted.rows[0].id;
        if (acc.role === 'restaurant') {
          await client.query(
            `INSERT INTO restaurants (id, lat, lng) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
            [userId, 12.9716, 77.5946],
          );
        } else if (acc.role === 'rider') {
          await client.query(
            `INSERT INTO riders (id, capacity) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
            [userId, 2],
          );
        }
      }
    }

    if (env.ADMIN_SEED_PASSWORD) {
      const adminPasswordHash = hashPassword(env.ADMIN_SEED_PASSWORD);
      await client.query(
        `INSERT INTO users (id, role, name, email, password_hash)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (email) DO UPDATE
           SET role = 'admin',
               password_hash = EXCLUDED.password_hash`,
        [randomUUID(), 'admin', 'Ops Admin', 'admin@tomato.local', adminPasswordHash],
      );
    }
  });
}
