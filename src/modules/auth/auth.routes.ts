import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { Env } from '../../config/env.js';
import { createAuthenticateHook, ROLES } from '../../shared/auth/jwt.js';
import { getUserProfile, loginUser, registerUser } from './auth.service.js';

interface AuthRoutesOptions {
  env: Env;
  pool: Pool;
}

const authUserSchema = z.object({
  id: z.string().uuid(),
  role: z.enum(ROLES),
  name: z.string(),
  email: z.string(),
});

const authResponseSchema = z.object({
  token: z.string(),
  user: authUserSchema,
});

export const authRoutes: FastifyPluginAsync<AuthRoutesOptions> = async (fastify, opts) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const authenticate = createAuthenticateHook(opts.env);

  app.post(
    '/register',
    {
      schema: {
        tags: ['auth'],
        summary: 'Register a customer, restaurant, or rider account and obtain a JWT',
        body: z.object({
          email: z.string().email(),
          password: z.string().min(6).max(128),
          name: z.string().min(1).max(100).optional(),
          role: z.enum(['customer', 'restaurant', 'rider']).default('customer'),
          lat: z.number().min(-90).max(90).optional(),
          lng: z.number().min(-180).max(180).optional(),
          capacity: z.number().int().positive().max(20).optional(),
        }),
        response: {
          201: authResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const session = await registerUser(opts.pool, opts.env, request.body);
      return reply.status(201).send(session);
    },
  );

  app.post(
    '/login',
    {
      schema: {
        tags: ['auth'],
        summary: 'Login with email and password to receive a JWT token',
        body: z.object({
          email: z.string().email(),
          password: z.string().min(1),
        }),
        response: {
          200: authResponseSchema,
        },
      },
    },
    async (request) => {
      return loginUser(opts.pool, opts.env, request.body.email, request.body.password);
    },
  );

  app.get(
    '/me',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['auth'],
        summary: 'Return the authenticated actor profile',
        security: [{ bearerAuth: [] }],
        response: {
          200: authUserSchema,
        },
      },
    },
    async (request) => {
      return getUserProfile(opts.pool, request.actor!.id);
    },
  );
};
