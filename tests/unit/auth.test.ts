import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { loadEnv } from '../../src/config/env.js';
import { assertActorOrAdmin, signActorToken, verifyActorToken } from '../../src/shared/auth/jwt.js';
import { hashPassword, verifyPassword } from '../../src/shared/auth/password.js';
import { AppError } from '../../src/shared/errors/app-error.js';
import { buildApp } from '../../src/shared/http/app.js';

const testEnv = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://tomato:tomato@localhost:5432/tomato_live',
  REDIS_URL: 'redis://localhost:6379',
  JWT_SECRET: 'test-jwt-secret-at-least-16-chars',
  ENABLE_EVAL_HOOKS: 'true',
});

describe('JWT Auth, Password Hashing & Login/Register', () => {
  it('signs and verifies actor JWT claims', () => {
    const token = signActorToken({ id: 'actor-123', role: 'rider' }, testEnv);
    const verified = verifyActorToken(token, testEnv);
    expect(verified).toEqual({ id: 'actor-123', role: 'rider' });
  });

  it('rejects tampered or malformed JWT tokens', () => {
    expect(() => verifyActorToken('not.a.valid.jwt', testEnv)).toThrowError(AppError);
  });

  it('enforces actor ownership unless actor is admin', () => {
    expect(() => assertActorOrAdmin({ id: 'r1', role: 'rider' }, 'r1')).not.toThrow();
    expect(() => assertActorOrAdmin({ id: 'admin-1', role: 'admin' }, 'r1')).not.toThrow();
    expect(() => assertActorOrAdmin({ id: 'r2', role: 'rider' }, 'r1')).toThrowError(AppError);
  });

  it('hashes and verifies passwords with scrypt timingSafeEqual', () => {
    const hash = hashPassword('SecretPass123!');
    expect(verifyPassword('SecretPass123!', hash)).toBe(true);
    expect(verifyPassword('WrongPass', hash)).toBe(false);
    expect(verifyPassword('SecretPass123!', 'malformed')).toBe(false);
  });

  it('supports POST /api/auth/register, POST /api/auth/login, and GET /api/auth/me', async () => {
    const storedUsers = new Map<
      string,
      { id: string; role: string; name: string; email: string; password_hash: string }
    >();

    const mockClient = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes('INSERT INTO users')) {
          const email = String(params?.[3]);
          if (storedUsers.has(email)) {
            const dup = new Error('duplicate') as Error & { code: string };
            dup.code = '23505';
            throw dup;
          }
          storedUsers.set(email, {
            id: String(params?.[0]),
            role: String(params?.[1]),
            name: String(params?.[2]),
            email,
            password_hash: String(params?.[4]),
          });
        }
        return { rows: [], rowCount: 1 };
      }),
      release: vi.fn(),
    };

    const pool = {
      connect: vi.fn().mockResolvedValue(mockClient),
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes('WHERE email = $1')) {
          const found = storedUsers.get(String(params?.[0]));
          return found ? { rows: [found], rowCount: 1 } : { rows: [], rowCount: 0 };
        }
        if (sql.includes('WHERE id = $1')) {
          const found = Array.from(storedUsers.values()).find((u) => u.id === params?.[0]);
          return found ? { rows: [found], rowCount: 1 } : { rows: [], rowCount: 0 };
        }
        return { rows: [], rowCount: 0 };
      }),
    } as unknown as Pool;
    const redis = { ping: vi.fn() } as unknown as Redis;
    const app = await buildApp({ env: testEnv, pool, redis });

    const reg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'alice@example.com', password: 'password123', role: 'customer' },
    });
    expect(reg.statusCode).toBe(201);
    expect(reg.json().user.email).toBe('alice@example.com');

    const badLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'alice@example.com', password: 'wrong' },
    });
    expect(badLogin.statusCode).toBe(401);

    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'alice@example.com', password: 'password123' },
    });
    expect(login.statusCode).toBe(200);
    const token = login.json().token as string;

    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json().email).toBe('alice@example.com');

    await app.close();
  });
});
