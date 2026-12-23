import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { Env } from '../../config/env.js';
import { AppError } from '../../shared/errors/app-error.js';
import { ORDER_STATUSES } from '../orders/orders.state-machine.js';
import type { OrderServiceHooks } from '../orders/orders.service.js';
import { processPaymentWebhook } from './payments.service.js';
import { verifyWebhookSignature } from './payments.signature.js';

interface PaymentsRoutesOptions {
  env: Env;
  pool: Pool;
  hooks?: OrderServiceHooks;
}

type RequestWithRawBody = FastifyRequest & { rawBody?: string };

const paymentWebhookBodySchema = z.object({
  id: z.string().min(1).max(255),
  type: z.string().min(1).max(100),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.number().positive(),
  }),
});

const paymentWebhookResponseSchema = z.object({
  received: z.literal(true),
  duplicate: z.boolean(),
  event_id: z.string(),
  order_id: z.string().uuid(),
  order_status: z.enum(ORDER_STATUSES),
  payment_status: z.enum(['PENDING', 'SUCCEEDED', 'FAILED']),
});

export const paymentsRoutes: FastifyPluginAsync<PaymentsRoutesOptions> = async (
  fastify,
  opts,
) => {
  fastify.addContentTypeParser(
    'application/json',
    { parseAs: 'string' },
    (req, body, done) => {
      const raw = typeof body === 'string' ? body : body.toString('utf8');
      (req as RequestWithRawBody).rawBody = raw;
      try {
        done(null, raw ? JSON.parse(raw) : {});
      } catch {
        done(new AppError(400, 'INVALID_JSON', 'Invalid JSON request body'), undefined);
      }
    },
  );

  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.post(
    '/webhook',
    {
      schema: {
        tags: ['payments'],
        summary: 'Process HMAC-SHA256 signed payment provider webhook idempotently',
        headers: z
          .object({
            'x-signature': z.string().optional(),
          })
          .passthrough(),
        body: paymentWebhookBodySchema,
        response: {
          200: paymentWebhookResponseSchema,
        },
      },
    },
    async (request) => {
      const rawBody = (request as RequestWithRawBody).rawBody ?? JSON.stringify(request.body);
      const sigHeader = request.headers['x-signature'];
      const headerValue = Array.isArray(sigHeader) ? sigHeader[0] : sigHeader;

      const signatureTimestamp = verifyWebhookSignature({
        headerValue,
        rawBody,
        secret: opts.env.PAYMENT_WEBHOOK_SECRET,
        toleranceSeconds: opts.env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS,
      });

      return processPaymentWebhook(opts.pool, request.body, signatureTimestamp, opts.hooks);
    },
  );
};
