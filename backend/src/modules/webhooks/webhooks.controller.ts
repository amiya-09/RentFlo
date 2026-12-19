import type { Request, Response } from 'express';
import { env } from '../../config/env.js';
import { AppError } from '../../lib/AppError.js';
import { verifyWebhookSignature } from '../../lib/razorpaySignature.js';
import { handleRazorpayWebhook } from './webhooks.service.js';

// POST /webhooks/razorpay. 200 { received: true } for everything Razorpay really sent, even
// what we can't use (webhooks.payload.ts). Razorpay reads only the status.
export async function razorpayWebhookHandler(req: Request, res: Response): Promise<void> {
  const signature = req.get('x-razorpay-signature') ?? '';
  // express.raw gives a Buffer, or nothing when the request had no body.
  const rawBody: unknown = req.body;
  if (
    !Buffer.isBuffer(rawBody) ||
    !verifyWebhookSignature(rawBody, signature, env.RAZORPAY_WEBHOOK_SECRET)
  ) {
    // Logged, because the likely cause is a secret that differs from the dashboard's.
    console.error('Razorpay webhook refused: invalid signature');
    throw new AppError(400, 'Invalid signature');
  }
  // Razorpay doesn't promise the id is always there. The signature does as well: the same
  // body always has the same one.
  const eventId = req.get('x-razorpay-event-id') || `signature:${signature}`;
  await handleRazorpayWebhook(rawBody, eventId);
  res.status(200).json({ received: true });
}
