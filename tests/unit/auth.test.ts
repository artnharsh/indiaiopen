import { describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/config/env.js';
import {
  assertActorOrAdmin,
  signActorToken,
  verifyActorToken,
} from '../../src/shared/auth/jwt.js';
import { AppError } from '../../src/shared/errors/app-error.js';

const testEnv = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://tomato:tomato@localhost:5432/tomato_live',
  REDIS_URL: 'redis://localhost:6379',
  JWT_SECRET: 'test-jwt-secret-at-least-16-chars',
  ENABLE_EVAL_HOOKS: 'true',
});

describe('JWT Auth & RBAC helpers', () => {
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
});
