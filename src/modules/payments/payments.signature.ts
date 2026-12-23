import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from '../../shared/errors/app-error.js';

export interface ParsedSignatureHeader {
  timestamp: number;
  v1: string;
}

export function parseSignatureHeader(headerValue: string | undefined): ParsedSignatureHeader {
  if (!headerValue || typeof headerValue !== 'string') {
    throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Missing X-Signature header');
  }

  let timestampStr: string | undefined;
  let v1: string | undefined;

  for (const part of headerValue.split(',')) {
    const trimmed = part.trim();
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    const val = trimmed.slice(eqIndex + 1).trim();
    if (key === 't') timestampStr = val;
    if (key === 'v1') v1 = val;
  }

  if (!timestampStr || !/^\d+$/.test(timestampStr)) {
    throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Invalid signature timestamp');
  }
  if (!v1 || !/^[a-fA-F0-9]{64}$/.test(v1)) {
    throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Invalid v1 HMAC signature format');
  }

  return {
    timestamp: Number(timestampStr),
    v1: v1.toLowerCase(),
  };
}

export function computeWebhookSignature(
  secret: string,
  timestamp: number,
  rawBody: string,
): string {
  return createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

export function verifyWebhookSignature(params: {
  headerValue: string | undefined;
  rawBody: string;
  secret: string;
  toleranceSeconds: number;
  nowSeconds?: number;
}): number {
  const { timestamp, v1 } = parseSignatureHeader(params.headerValue);
  const nowSeconds = params.nowSeconds ?? Math.floor(Date.now() / 1000);

  if (Math.abs(nowSeconds - timestamp) > params.toleranceSeconds) {
    throw new AppError(
      401,
      'WEBHOOK_TIMESTAMP_EXPIRED',
      'Webhook signature timestamp is outside the allowed tolerance window',
    );
  }

  const expectedHex = computeWebhookSignature(params.secret, timestamp, params.rawBody);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(v1, 'hex');

  if (
    expectedBuf.length !== providedBuf.length ||
    !timingSafeEqual(expectedBuf, providedBuf)
  ) {
    throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Webhook signature verification failed');
  }

  return timestamp;
}
