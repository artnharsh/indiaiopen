import { GoogleGenAI, Type, type Content, type FunctionDeclaration } from '@google/genai';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import type { Env } from '../../config/env.js';
import type { AuthActor } from '../../shared/auth/jwt.js';
import { AppError } from '../../shared/errors/app-error.js';
import { ORDER_STATUSES, type OrderStatus } from '../orders/orders.state-machine.js';
import type { DelayClassificationResult, DelayReasonCode } from './support.classifier.js';
import {
  toolClassifyDelayReason,
  toolGetDispatchHistory,
  toolGetLatestCustomerOrder,
  toolGetOrderStatus,
  toolGetRiderLocationAndEta,
  type SupportToolContext,
} from './support.tools.js';

export interface AskSupportInput {
  order_id?: string;
  question: string;
}

export interface AskSupportResponse {
  answer: string;
  order_id: string;
  status: OrderStatus;
  eta_seconds: number;
  delay_reason: DelayReasonCode;
  delay_details: DelayClassificationResult;
  tool_calls: string[];
  grounded: true;
  provider: 'gemini' | 'grounded-fallback';
}

export interface LlmRunner {
  generateGroundedAnswer(params: {
    question: string;
    orderId: string;
    executeTool: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  }): Promise<string>;
}

const SUPPORT_FUNCTION_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'get_order_status',
    description:
      'Fetch live order status, payment status, rider assignment, and key lifecycle timestamps from PostgreSQL.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        order_id: { type: Type.STRING, description: 'UUID of the order' },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'get_dispatch_history',
    description:
      'Fetch dispatch offer attempts, expired/pending offer counts, and order timeline events for delay diagnosis.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        order_id: { type: Type.STRING, description: 'UUID of the order' },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'get_rider_location_and_eta',
    description:
      'Fetch current rider GPS coordinates, online status, and dynamically calculated ETA in seconds from Redis.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        order_id: { type: Type.STRING, description: 'UUID of the order' },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'classify_delay_reason',
    description:
      'Run the deterministic operational delay classifier to identify why an order may be delayed.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        order_id: { type: Type.STRING, description: 'UUID of the order' },
      },
      required: ['order_id'],
    },
  },
];

function buildSystemInstruction(env: Env): string {
  return [
    'You are Tomato Live customer and operations support assistant.',
    'STRICT GROUNDING RULES:',
    '1. NEVER invent, guess, or assume any live order status, rider assignment, payment status, or ETA.',
    '2. ALWAYS call the provided tools to read real live order, dispatch, and rider tracking state before answering.',
    '3. Only report live statuses, rider details, delay reasons, and ETA numbers directly returned by tool calls.',
    `4. ONLY if the user specifically asks when or how a rider is assigned, briefly explain Tomato Live dispatch policy after stating the live order state: dispatch starts automatically once the restaurant marks an order ready for pickup, offering to the nearest available online rider within ${env.DISPATCH_RADIUS_KM} km (${env.OFFER_TIMEOUT_SECONDS}-second acceptance window). Do NOT include dispatch mechanics when the user only asks about order status or rider info.`,
    '5. Answer only what was asked; keep replies concise, customer-friendly, and free of raw internal JSON keys like total_offers.',
  ].join('\n');
}

export function createGeminiRunner(env: Env): LlmRunner | null {
  if (!env.GEMINI_API_KEY) {
    return null;
  }

  const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
  const systemInstruction = buildSystemInstruction(env);

  return {
    async generateGroundedAnswer({ question, orderId, executeTool }): Promise<string> {
      const contents: Content[] = [
        {
          role: 'user',
          parts: [
            {
              text: `Customer/Ops question regarding order ${orderId}: ${question}`,
            },
          ],
        },
      ];

      for (let step = 0; step < 5; step++) {
        const response = await ai.models.generateContent({
          model: env.GEMINI_MODEL,
          contents,
          config: {
            systemInstruction,
            temperature: 0.1,
            tools: [{ functionDeclarations: SUPPORT_FUNCTION_DECLARATIONS }],
          },
        });

        const calls = response.functionCalls;
        if (!calls || calls.length === 0) {
          const text = response.text?.trim();
          if (!text) {
            throw new Error('Gemini returned empty text response');
          }
          return text;
        }

        const candidateContent = response.candidates?.[0]?.content;
        if (candidateContent) {
          contents.push(candidateContent);
        }

        const responseParts = [];
        for (const call of calls) {
          const fnName = call.name ?? '';
          const args = (call.args ?? {}) as Record<string, unknown>;
          const toolOutput = await executeTool(fnName, args);
          responseParts.push({
            functionResponse: {
              name: fnName,
              response: { output: toolOutput },
            },
          });
        }

        contents.push({
          role: 'user',
          parts: responseParts,
        });
      }

      throw new Error('Gemini exceeded maximum tool-call iterations');
    },
  };
}

function buildFallbackAnswer(params: {
  status: OrderStatus;
  etaSeconds: number;
  riderId: string | null;
  delay: DelayClassificationResult;
}): string {
  const etaMinutes = Math.max(1, Math.round(params.etaSeconds / 60));
  const etaPhrase =
    params.status === 'DELIVERED' || params.status === 'CANCELLED'
      ? ''
      : ` Estimated delivery time is ~${etaMinutes} min (${params.etaSeconds}s).`;
  const riderPhrase = params.riderId
    ? ` Assigned rider: ${params.riderId}.`
    : ' No rider is currently assigned.';

  return `Order status is currently ${params.status}.${riderPhrase}${etaPhrase} ${params.delay.summary}`;
}

function isAnswerStatusConsistent(answer: string, actualStatus: OrderStatus): boolean {
  const upper = answer.toUpperCase();
  for (const status of ORDER_STATUSES) {
    if (status === actualStatus) continue;
    const explicitPattern = new RegExp(
      `\\b(STATUS\\s+IS|CURRENTLY|STATE\\s+IS)\\s+\\**${status}\\**\\b`,
    );
    if (explicitPattern.test(upper)) {
      return false;
    }
  }
  return true;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function askOrderSupport(
  deps: {
    env: Env;
    pool: Pool;
    redis: Redis;
    llmRunner?: LlmRunner | null;
  },
  actor: AuthActor,
  input: AskSupportInput,
): Promise<AskSupportResponse> {
  const ctx: SupportToolContext = {
    pool: deps.pool,
    redis: deps.redis,
    actor,
    offlineSeconds: deps.env.RIDER_OFFLINE_SECONDS,
  };

  let targetOrderId = input.order_id;
  const calledTools: string[] = [];
  let modelToolCalls = 0;

  if (!targetOrderId) {
    calledTools.push('get_latest_customer_order');
    const latest = await toolGetLatestCustomerOrder(ctx);
    targetOrderId = latest.order_id;
  }

  const executeTool = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    const requestedOrderId =
      typeof args.order_id === 'string' && args.order_id ? args.order_id : targetOrderId!;
    modelToolCalls++;
    calledTools.push(name);

    switch (name) {
      case 'get_order_status':
        return toolGetOrderStatus(ctx, requestedOrderId);
      case 'get_dispatch_history':
        return toolGetDispatchHistory(ctx, requestedOrderId);
      case 'get_rider_location_and_eta':
        return toolGetRiderLocationAndEta(ctx, requestedOrderId);
      case 'classify_delay_reason':
        return toolClassifyDelayReason(ctx, requestedOrderId);
      default:
        throw new AppError(400, 'UNKNOWN_SUPPORT_TOOL', `Unsupported support tool: ${name}`);
    }
  };

  // Always verify grounded snapshot + delay classification from real tools
  const [trackingSnap, delayResult] = await Promise.all([
    toolGetRiderLocationAndEta(ctx, targetOrderId),
    toolClassifyDelayReason(ctx, targetOrderId),
  ]);

  const runner = deps.llmRunner !== undefined ? deps.llmRunner : createGeminiRunner(deps.env);
  if (runner) {
    try {
      const geminiAnswer = await withTimeout(
        runner.generateGroundedAnswer({
          question: input.question,
          orderId: targetOrderId,
          executeTool,
        }),
        deps.env.LLM_TIMEOUT_MS,
        'Gemini support generation',
      );

      if (modelToolCalls === 0) {
        throw new Error('LLM generated an answer without invoking any grounded support tool');
      }

      if (!isAnswerStatusConsistent(geminiAnswer, trackingSnap.status)) {
        throw new Error(
          `LLM answer contradicted authoritative order status ${trackingSnap.status}`,
        );
      }

      return {
        answer: geminiAnswer,
        order_id: targetOrderId,
        status: trackingSnap.status,
        eta_seconds: trackingSnap.eta_seconds,
        delay_reason: delayResult.delay_reason,
        delay_details: delayResult,
        tool_calls: Array.from(new Set(calledTools)),
        grounded: true,
        provider: 'gemini',
      };
    } catch (err) {
      console.warn(
        'Gemini support runner failed, falling back to deterministic grounded response:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  calledTools.push('get_rider_location_and_eta', 'classify_delay_reason');
  return {
    answer: buildFallbackAnswer({
      status: trackingSnap.status,
      etaSeconds: trackingSnap.eta_seconds,
      riderId: trackingSnap.rider_id,
      delay: delayResult,
    }),
    order_id: targetOrderId,
    status: trackingSnap.status,
    eta_seconds: trackingSnap.eta_seconds,
    delay_reason: delayResult.delay_reason,
    delay_details: delayResult,
    tool_calls: Array.from(new Set(calledTools)),
    grounded: true,
    provider: 'grounded-fallback',
  };
}

export async function getOpsDelaySummary(
  pool: Pool,
  redis: Redis,
  offlineSeconds: number,
): Promise<{
  total_active_orders: number;
  by_delay_reason: Record<string, number>;
  delayed_orders: Array<{
    order_id: string;
    status: OrderStatus;
    delay_reason: DelayReasonCode;
    severity: string;
    summary: string;
  }>;
}> {
  const res = await pool.query<{ id: string; status: OrderStatus }>(
    `SELECT id, status
     FROM orders
     WHERE status NOT IN ('DELIVERED', 'CANCELLED')
     ORDER BY created_at ASC
     LIMIT 200`,
  );

  const byReason: Record<string, number> = {};
  const delayedOrders: Array<{
    order_id: string;
    status: OrderStatus;
    delay_reason: DelayReasonCode;
    severity: string;
    summary: string;
  }> = [];

  for (const row of res.rows) {
    const classification = await toolClassifyDelayReason(
      { pool, redis, actor: { id: 'ops-admin', role: 'admin' }, offlineSeconds },
      row.id,
    );
    byReason[classification.delay_reason] = (byReason[classification.delay_reason] ?? 0) + 1;
    if (classification.delay_reason !== 'ON_TIME') {
      delayedOrders.push({
        order_id: row.id,
        status: row.status,
        delay_reason: classification.delay_reason,
        severity: classification.severity,
        summary: classification.summary,
      });
    }
  }

  return {
    total_active_orders: res.rows.length,
    by_delay_reason: byReason,
    delayed_orders: delayedOrders,
  };
}
