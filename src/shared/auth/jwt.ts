import type { FastifyRequest } from 'fastify';
import jwt, { type SignOptions } from 'jsonwebtoken';
import type { Env } from '../../config/env.js';
import { AppError } from '../errors/app-error.js';

export const ROLES = ['customer', 'restaurant', 'rider', 'admin'] as const;
export type Role = (typeof ROLES)[number];

export interface AuthActor {
  id: string;
  role: Role;
}

interface JwtClaims {
  sub: string;
  role: Role;
  exp?: number;
}

interface CachedTokenEntry {
  actor: AuthActor;
  validUntilMs: number;
}

const TOKEN_CACHE_MAX_SIZE = 20_000;
const TOKEN_CACHE_TTL_MS = 30_000;
const verifiedTokenCache = new Map<string, CachedTokenEntry>();

declare module 'fastify' {
  interface FastifyRequest {
    actor?: AuthActor;
  }
}

export function signActorToken(actor: AuthActor, env: Env): string {
  const options: SignOptions = {
    expiresIn: env.JWT_EXPIRES_IN as SignOptions['expiresIn'],
  };
  return jwt.sign({ sub: actor.id, role: actor.role }, env.JWT_SECRET, options);
}

export function verifyActorToken(token: string, env: Env): AuthActor {
  const now = Date.now();
  const cacheKey = `${env.JWT_SECRET}:${token}`;
  const cached = verifiedTokenCache.get(cacheKey);
  if (cached) {
    if (cached.validUntilMs > now) {
      return cached.actor;
    }
    verifiedTokenCache.delete(cacheKey);
  }

  try {
    const decoded = jwt.verify(token, env.JWT_SECRET) as Partial<JwtClaims>;
    if (
      typeof decoded.sub !== 'string' ||
      !decoded.sub ||
      typeof decoded.role !== 'string' ||
      !ROLES.includes(decoded.role as Role)
    ) {
      throw new AppError(401, 'UNAUTHORIZED', 'Invalid token claims');
    }
    const actor: AuthActor = {
      id: decoded.sub,
      role: decoded.role as Role,
    };
    const expMs = typeof decoded.exp === 'number' ? decoded.exp * 1000 : now + TOKEN_CACHE_TTL_MS;
    const validUntilMs = Math.min(expMs, now + TOKEN_CACHE_TTL_MS);
    if (validUntilMs > now) {
      if (verifiedTokenCache.size >= TOKEN_CACHE_MAX_SIZE) {
        verifiedTokenCache.clear();
      }
      verifiedTokenCache.set(cacheKey, { actor, validUntilMs });
    }
    return actor;
  } catch (err) {
    if (err instanceof AppError) {
      throw err;
    }
    throw new AppError(401, 'UNAUTHORIZED', 'Invalid or expired authorization token');
  }
}

export function createAuthenticateHook(env: Env) {
  return async function authenticate(request: FastifyRequest): Promise<void> {
    if (request.actor) {
      return;
    }
    const authHeader = request.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new AppError(401, 'UNAUTHORIZED', 'Missing Bearer authorization header');
    }
    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      throw new AppError(401, 'UNAUTHORIZED', 'Empty authorization token');
    }
    request.actor = verifyActorToken(token, env);
  };
}

export function requireRoles(...allowedRoles: Role[]) {
  return async function authorizeRole(request: FastifyRequest): Promise<void> {
    if (!request.actor) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }
    if (!allowedRoles.includes(request.actor.role)) {
      throw new AppError(403, 'FORBIDDEN', 'Role is not permitted for this action');
    }
  };
}

export function assertActorOrAdmin(actor: AuthActor, targetActorId: string): void {
  if (actor.role !== 'admin' && actor.id !== targetActorId) {
    throw new AppError(403, 'FORBIDDEN', 'Cannot act on behalf of another actor');
  }
}
