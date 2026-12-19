import express, { Router } from 'express';
import { razorpayWebhookHandler } from './webhooks.controller.js';

// Mounted at /api/v1/webhooks, BEFORE express.json() (app.ts): the signature is over the exact
// bytes, so this route needs the body as it came. No login and no rate limit: the signature
// is the proof, and a limit would turn real payments away.
export const webhooksRouter = Router();

// Any content type, so nothing Razorpay sends is skipped. Over 100 KB is a 413, before any
// hashing; its messages are a few KB.
const rawBody = express.raw({ type: () => true, limit: '100kb' });

webhooksRouter.post('/razorpay', rawBody, razorpayWebhookHandler);
